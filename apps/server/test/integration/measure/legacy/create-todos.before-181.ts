/*
 * [측정용 재구성] #181 직전의 createTodos 저장·보상 로직.
 *
 * 원본: e6a5c38^ (#152 + #153 시점) apps/server/src/services/todos.service.ts 의 createTodos.
 * 당시 코드는 통합테스트 인프라(06-16 추가)보다 오래돼 그대로 돌릴 수 없으므로,
 * 현재 스키마(Todo.repoId, unique(repoId, githubIssueNumber))에 맞춰 저장·보상 부분만 옮겼다.
 *   - 이슈를 순서대로 전부 생성
 *   - Todo 는 prisma.$transaction 으로 한 번에 저장 (전부 성공 / 전부 롤백)
 *   - 어떤 단계든 실패하면 만든 이슈를 "전부" best-effort close
 * 알림(#309)·담당자 룸 멤버 검증(#355)처럼 #181 이후에 들어간 부분은 넣지 않았다
 * (경합 결과에 영향 없음).
 */
import { AppError } from '@/errors/AppError.js';
import { prisma } from '@/lib/prisma.js';
import { closeIssue, createIssue } from '@/services/github/github.service.js';

interface TodoInput {
  title: string;
  body?: string | null;
  labels: string[];
  assignee_id?: string | null;
  minutes_id?: string | null;
  create_issue: boolean;
}

export async function createTodosBefore181(
  userId: string,
  roomId: string,
  input: { todos: TodoInput[] },
) {
  const { todos } = input;

  const room = await prisma.room.findUnique({
    where: { id: roomId },
    include: { repos: { select: { id: true, fullName: true } } },
  });
  if (room === null) throw new AppError('ROOM_NOT_FOUND');
  const repo = room.repos[0];
  if (repo === undefined) throw new AppError('ROOM_REPO_NOT_FOUND');

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { accessToken: true },
  });
  if (user?.accessToken == null) throw new AppError('GITHUB_SCOPE_REQUIRED');
  const token = user.accessToken;
  const [repoOwner, repoName] = repo.fullName.split('/');

  const assigneeIds = [
    ...new Set(todos.map(t => t.assignee_id).filter((v): v is string => !!v)),
  ];
  const members = await prisma.user.findMany({
    where: { id: { in: assigneeIds } },
    select: { id: true, githubUsername: true },
  });
  const githubUsernameMap = new Map(members.map(m => [m.id, m.githubUsername]));

  const issueNumberByIndex = new Map<number, number>();
  const createdIssueNumbers: number[] = [];

  try {
    for (const [index, todo] of todos.entries()) {
      if (!todo.create_issue) continue;
      const login = todo.assignee_id
        ? githubUsernameMap.get(todo.assignee_id)
        : undefined;
      const issueNumber = await createIssue(
        token,
        repoOwner,
        repoName,
        todo.title,
        todo.body ?? undefined,
        todo.labels,
        login ? [login] : [],
      );
      issueNumberByIndex.set(index, issueNumber);
      createdIssueNumbers.push(issueNumber);
    }

    // 모든 Todo 를 단일 트랜잭션으로 저장 (전부 성공 또는 전부 롤백)
    return await prisma.$transaction(
      todos.map((todo, index) =>
        prisma.todo.create({
          data: {
            roomId,
            repoId: issueNumberByIndex.has(index) ? repo.id : null,
            assigneeId: todo.assignee_id ?? null,
            minutesId: todo.minutes_id ?? null,
            title: todo.title,
            body: todo.body ?? null,
            labels: todo.labels,
            githubIssueNumber: issueNumberByIndex.get(index) ?? null,
          },
        }),
      ),
    );
  } catch (error) {
    // 만든 이슈를 전부 best-effort 로 닫는다
    await Promise.allSettled(
      createdIssueNumbers.map(n => closeIssue(token, repoOwner, repoName, n)),
    );
    throw error;
  }
}
