'use client';

import { useState } from 'react';
import { Button } from '@heroui/react';
import { useQuery } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import type { ActionItem } from '@/services/minutes/model';
import { fetchRoomMembers } from '@/services/rooms/api';
import type { RoomProfile } from '@/services/rooms/model';
import { createTodos } from '@/services/todos/api';
import type { TodoItem } from '@/services/todos/model';
import { apiClient } from '@/lib/api';

const LABEL_OPTIONS = ['feat', 'bug', 'docs', 'refactor', 'enhancement'];

interface Collaborator {
  login: string;
  avatarUrl: string;
  permission: string;
}

interface Props {
  issues: ActionItem[];
  onClose: () => void;
  onUpload: (editedIssues: ActionItem[]) => Promise<void>;
  minutesId: string | null;
  roomId: string;
}

async function fetchCollaborators(roomId: string): Promise<Collaborator[]> {
  return apiClient.get<Collaborator[]>(`rooms/${roomId}/repo/collaborators`);
}

// GitHub 아이디는 대소문자를 구분하지 않는다
function isSameLogin(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase();
}

function findMember(members: RoomProfile[], login: string) {
  return members.find(m => isSameLogin(m.github_username, login));
}

function toAssignee(member: RoomProfile) {
  return {
    id: member.id,
    github_username: member.github_username,
    avatar_url: member.avatar_url,
  };
}

/*
 * 서버는 담당자를 룸 멤버의 사용자 ID 로만 받는다. 이미 룸을 나간 담당자는
 * 미배정으로 바꿔, 화면에 보이는 담당자와 발행되는 담당자를 같게 한다.
 */
function resolveAssignee(
  assignee: ActionItem['assignee'] | undefined,
  members: RoomProfile[],
): ActionItem['assignee'] {
  if (!assignee) return null;

  const member = findMember(members, assignee.github_username);
  return member ? toAssignee(member) : null;
}

// 값이 없는 항목은 null 이 아니라 아예 빼고 보낸다(서버 스키마가 null 을 거절)
function toTodoItem(issue: ActionItem, minutesId: string | null): TodoItem {
  return {
    title: issue.title,
    labels: issue.labels,
    create_issue: true,
    ...(issue.body ? { body: issue.body } : {}),
    ...(minutesId ? { minutes_id: minutesId } : {}),
    ...(issue.assignee ? { assignee_id: issue.assignee.id } : {}),
  };
}

function getPublishErrorMessage(error: unknown) {
  // 응답을 못 받았으면 서버에서는 발행이 끝났을 수 있다
  return isAxiosError(error) && error.response
    ? '이슈를 발행하지 못했습니다. 제목과 담당자를 확인한 뒤 다시 시도해 주세요.'
    : '서버의 응답을 받지 못했습니다. GitHub에 이슈가 생겼는지 확인한 뒤 다시 시도해 주세요.';
}

export default function ReviewModal({
  issues,
  onClose,
  onUpload,
  minutesId,
  roomId,
}: Props) {
  const [editedIssues, setEditedIssues] = useState<ActionItem[]>(issues);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const {
    data: collaborators = [],
    isLoading: isCollabLoading,
    isError: isCollabError,
  } = useQuery({
    queryKey: ['collaborators', roomId],
    queryFn: () => fetchCollaborators(roomId),
    staleTime: 1000 * 60 * 5, // 5분 캐시
  });

  const {
    data: memberData,
    isLoading: isMembersLoading,
    isError: isMembersError,
  } = useQuery({
    queryKey: ['room-members', roomId],
    queryFn: () => fetchRoomMembers(roomId),
  });
  const members = memberData?.members;

  // 멤버 목록을 못 불러왔으면 AI 가 적어 둔 담당자를 그대로 쓴다
  const resolvedIssues = members
    ? editedIssues.map(issue => ({
        ...issue,
        assignee: resolveAssignee(issue.assignee, members),
      }))
    : editedIssues;

  const isCollaborator = (login: string) =>
    collaborators.some(c => isSameLogin(c.login, login));

  const handleUpload = async () => {
    if (isUploading) return;

    setIsUploading(true);
    setUploadError(null);

    try {
      await createTodos(roomId, {
        todos: resolvedIssues.map(issue => toTodoItem(issue, minutesId)),
      });
    } catch (e) {
      console.error('❌ API 에러:', e);
      setUploadError(getPublishErrorMessage(e));
      setIsUploading(false);
      return;
    }

    // 발행이 끝났으므로 창이 바뀔 때까지 버튼을 다시 풀지 않는다
    await onUpload(resolvedIssues);
  };

  const updateIssue = <K extends keyof ActionItem>(
    idx: number,
    field: K,
    value: ActionItem[K],
  ) => {
    setEditedIssues(prev =>
      prev.map((item, i) => (i === idx ? { ...item, [field]: value } : item)),
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-none">
      <div className="flex max-h-[80vh] w-[580px] flex-col rounded-2xl bg-white shadow-2xl">
        <div className="flex shrink-0 items-start justify-between border-b border-border px-6 py-4">
          <div>
            <p className="text-sm font-black text-slate-800">
              GitHub 이슈 검토 및 사양 조율
            </p>
            <p className="mt-0.5 text-[11px] text-slate-400">
              발행 예정인 개별 백로그의 세부 담당자 및 라벨 태그를 개인
              맞춤화합니다.
            </p>
          </div>
          <button
            onClick={onClose}
            disabled={isUploading}
            className="text-slate-400 hover:text-slate-600 disabled:opacity-40"
          >
            ✕
          </button>
        </div>

        <div className="mx-4 mt-3 shrink-0 flex items-center justify-between rounded-xl border border-todak-coral-200 bg-todak-coral-50 px-4 py-2.5">
          <p className="text-xs font-bold text-todak-coral-500">
            🚀 총 {issues.length}개의 선택된 이슈를 최종 수정 및 발행합니다.
          </p>
          <span className="rounded-full bg-todak-coral-500 px-2 py-0.5 text-[10px] font-bold text-white">
            REVIEWING
          </span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto space-y-4 p-4">
          {resolvedIssues.map((issue, idx) => (
            <div
              key={idx}
              className="space-y-3 rounded-xl border border-border p-4"
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold text-todak-coral-400">
                  #AI_BACKLOG_ISSUE_{String(idx + 101)}
                </span>
                <span className="text-[10px] text-slate-400">
                  이슈 후보 {idx + 1}
                </span>
              </div>
              <div>
                <label className="mb-1 block text-[10px] font-bold text-slate-500">
                  이슈 제목 (Title)
                </label>
                <input
                  value={issue.title}
                  onChange={e => updateIssue(idx, 'title', e.target.value)}
                  className="w-full rounded-lg border border-border px-3 py-2 text-xs text-slate-700 focus:border-todak-coral-500 focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[10px] font-bold text-slate-500">
                    👤 담당 배정 (Assignee)
                  </label>
                  {isCollabLoading || isMembersLoading ? (
                    <div className="flex h-8 items-center rounded-lg border border-border px-3 text-[10px] text-slate-400">
                      불러오는 중...
                    </div>
                  ) : isCollabError || isMembersError ? (
                    <div className="flex h-8 items-center rounded-lg border border-red-200 bg-red-50 px-3 text-[10px] text-red-400">
                      담당자 목록을 불러올 수 없습니다
                    </div>
                  ) : (
                    <select
                      value={issue.assignee?.github_username ?? ''}
                      onChange={e => {
                        const member = findMember(
                          members ?? [],
                          e.target.value,
                        );
                        updateIssue(
                          idx,
                          'assignee',
                          member ? toAssignee(member) : null,
                        );
                      }}
                      className="w-full rounded-lg border border-border px-3 py-2 text-xs text-slate-700 focus:border-todak-coral-500 focus:outline-none"
                    >
                      <option value="">미배정</option>
                      {issue.assignee &&
                        !isCollaborator(issue.assignee.github_username) && (
                          <option value={issue.assignee.github_username}>
                            @{issue.assignee.github_username}
                          </option>
                        )}
                      {collaborators.map(c => {
                        const member = findMember(members ?? [], c.login);
                        return (
                          <option
                            key={c.login}
                            value={member?.github_username ?? c.login}
                            disabled={!member}
                          >
                            @{c.login}
                            {member ? '' : ' (룸 멤버 아님)'}
                          </option>
                        );
                      })}
                    </select>
                  )}
                </div>
                <div>
                  <label className="mb-1 block text-[10px] font-bold text-slate-500">
                    🏷️ 기능 라벨 (Label)
                  </label>
                  <select
                    value={issue.labels[0] ?? ''}
                    onChange={e => updateIssue(idx, 'labels', [e.target.value])}
                    className="w-full rounded-lg border border-border px-3 py-2 text-xs text-slate-700 focus:border-todak-coral-500 focus:outline-none"
                  >
                    {LABEL_OPTIONS.map(l => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[10px] font-bold text-slate-500">
                  이슈 본문 내용 (Markdown)
                </label>
                <textarea
                  value={issue.body ?? ''}
                  onChange={e => updateIssue(idx, 'body', e.target.value)}
                  rows={4}
                  className="w-full resize-none rounded-lg border border-border px-3 py-2 text-xs text-slate-700 focus:border-todak-coral-500 focus:outline-none"
                />
              </div>
            </div>
          ))}
        </div>

        {uploadError && (
          <p
            role="alert"
            className="mx-6 mb-3 shrink-0 text-[11px] font-bold text-red-500"
          >
            {uploadError}
          </p>
        )}

        <div className="flex shrink-0 items-center justify-between border-t border-border px-6 py-4">
          <p className="text-[10px] text-slate-400">
            선택 확인 후 깃허브 원저 백로그에 실시간 전송을 수행합니다.
          </p>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              onClick={onClose}
              isDisabled={isUploading}
              className="rounded-xl border border-border px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50"
            >
              이전 단계
            </Button>
            <Button
              variant="ghost"
              onClick={handleUpload}
              isDisabled={isUploading}
              className="rounded-xl bg-todak-coral-500 px-4 py-2 text-xs font-bold text-white hover:bg-todak-coral-600"
            >
              {isUploading ? '발행하는 중...' : 'github 업로드'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
