import { useState } from "react";
import type { FormEvent } from "react";
import { formatTimeWithSeconds } from "../lib/format";

import { apiFetch } from "../lib/api";

const endpoint = "/api/v1/memos";
const fieldClass = "w-full rounded-lg border border-[#cdd2c9] bg-[#fcfcf9] px-3 py-2 text-sm disabled:opacity-60";
const buttonClass = "rounded-lg border border-[#cdd2c9] px-3 py-1.5 text-xs hover:bg-[#eef0e8] disabled:opacity-45";
const messages: Record<string, string> = {
  invalid_memo: "请输入有效的标题和正文，或缩短内容后再试。",
  memo_not_found: "草稿已过期或不存在。",
  memo_limit: "备忘草稿已达到数量上限。",
  memo_conflict: "保存内容或目标文件有冲突，请刷新草稿列表。",
  memo_unavailable: "备忘目录当前不可用。",
  memo_write_failed: "写入失败，可以重试保存已确认的内容。",
  origin_rejected: "请求来源未通过同源校验。",
  session_required: "需要有效的本地管理员令牌。",
  rate_limited: "操作过于频繁，请稍后重试。",
};

interface Draft {
  id: string;
  title: string;
  body: string;
  expiresAt: number;
  frozen: boolean;
}
interface MemoList {
  available: boolean;
  drafts: Draft[];
}

class MemoRequestError extends Error {
  constructor(readonly status: number, reason: string) {
    super(messages[reason] ?? "备忘服务暂时不可用。");
  }
}

async function memoRequest<T>(token: string, path = "", payload?: object): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (payload) headers["Content-Type"] = "application/json";
  const response = await apiFetch(endpoint + path, {
    method: payload ? "POST" : "GET", headers, cache: "no-store",
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const result = await response.json();
  if (!response.ok || result?.ok !== true) throw new MemoRequestError(response.status, result?.reason);
  return result as T;
}

export function ConsoleMemos({ adminToken }: { adminToken: string }) {
  const [list, setList] = useState<MemoList>();
  const [editor, setEditor] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const titleLength = new TextEncoder().encode(editor?.title.trim() ?? "").length;
  const bodyLength = new TextEncoder().encode(editor?.body ?? "").length;

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setFeedback("");
    try {
      await operation();
    } catch (error) {
      if (error instanceof MemoRequestError && (error.status === 401 || error.status === 403)) {
        setList(undefined);
        setEditor(undefined);
      }
      setFeedback(error instanceof MemoRequestError ? error.message : "无法连接备忘服务，请重试。");
    } finally {
      setBusy(false);
    }
  }

  function load() {
    void run(async () => {
      const latest = await memoRequest<MemoList>(adminToken);
      setList(latest);
      if (!editor) return;
      const current = latest.drafts.find(({ id }) => id === editor.id);
      if (!current || current.frozen) setEditor(current);
      else if (editor.frozen) setEditor({ ...editor, frozen: false });
    });
  }

  function create() {
    void run(async () => {
      const { draft } = await memoRequest<{ draft: Draft }>(adminToken, "", {});
      setList((current) => ({ available: true, drafts: [draft, ...(current?.drafts ?? [])] }));
      setEditor(draft);
    });
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || busy) return;
    const { id, title, body } = editor;
    void run(async () => {
      try {
        const { filename } = await memoRequest<{ filename: string }>(adminToken, `/${id}/save`, { title, body });
        setList((current) => current && { ...current, drafts: current.drafts.filter((draft) => draft.id !== id) });
        setEditor(undefined);
        setFeedback(`已保存 ${filename}`);
      } catch (error) {
        if (!(error instanceof MemoRequestError) || error.status === 409 || error.status >= 500) {
          setEditor({ ...editor, frozen: true });
        }
        throw error;
      }
    });
  }

  return (
    <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-bold">个人备忘</h2>
          {list && <p className="text-xs text-[#5b6864]">{list.available ? "Obsidian 目录已就绪" : "Obsidian 目录不可用"}</p>}
        </div>
        <div className="flex gap-2">
          <button type="button" className={buttonClass} disabled={!adminToken || busy} onClick={load}>
            {list ? "刷新草稿" : "查看草稿"}
          </button>
          {list?.available && (
            <button type="button" className={buttonClass} disabled={busy} onClick={create}>新建手写草稿</button>
          )}
        </div>
      </div>
      {!adminToken && <p className="text-xs text-[#5b6864]">输入本地管理员令牌后可管理备忘。</p>}
      {list?.available && (
        <p className="text-xs text-[#5b6864]">口述时，在原生语音菜单选择「口述备忘」，再说「记一条备忘」和正文。</p>
      )}
      {list && (list.drafts.length ? (
        <ul className="max-h-48 space-y-1 overflow-auto">
          {list.drafts.map((draft) => (
            <li key={draft.id}>
              <button
                type="button" className={`${buttonClass} flex w-full items-center justify-between gap-2 text-left`}
                aria-pressed={editor?.id === draft.id} disabled={busy} onClick={() => setEditor(draft)}
              >
                <span className="min-w-0 truncate">{draft.title}</span>
                <span className="shrink-0 text-[#5b6864]">{draft.frozen ? "待重试" : "待确认"}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : <p className="text-xs text-[#5b6864]">暂无备忘草稿。</p>)}
      {editor && (
        <form onSubmit={save} className="space-y-3">
          <p className="text-xs text-[#5b6864]">有效至 {formatTimeWithSeconds(new Date(editor.expiresAt).toISOString())}</p>
          <label className="block space-y-1 text-xs">
            <span>标题</span>
            <input autoComplete="off" className={fieldClass} value={editor.title} disabled={busy || editor.frozen}
              onChange={(event) => setEditor({ ...editor, title: event.target.value })} />
          </label>
          <label className="block space-y-1 text-xs">
            <span>正文</span>
            <textarea autoComplete="off" rows={5} className={fieldClass} value={editor.body} disabled={busy || editor.frozen}
              onChange={(event) => setEditor({ ...editor, body: event.target.value })} />
          </label>
          {(titleLength > 240 || bodyLength > 16_384) && (
            <p className="text-xs text-[#7c3b16]">标题最多 240 字节，正文最多 16,384 字节。</p>
          )}
          <button
            type="submit" className={buttonClass}
            disabled={busy || !editor.title.trim() || !editor.body.trim() || titleLength > 240 || bodyLength > 16_384}
          >
            {editor.frozen ? "重试保存" : "确认保存到 Obsidian"}
          </button>
        </form>
      )}
      {feedback && <p role="status" className="break-all text-xs text-[#5b6864]">{feedback}</p>}
    </section>
  );
}
