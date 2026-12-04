import type { DeskPreferencesPatch, DeskRole, DeskRolePreferences, DeskRoleVoice, VoiceSnapshot } from "@ai-desk/shared";
import { ImagePlus, SlidersHorizontal, Volume2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { fetchVoiceAudition, fetchVoiceSnapshot, updateDeskPreferences, uploadDeskAvatar } from "../lib/api";
import {
  DESK_NUMBER_FIELDS,
  DESK_ROLES,
  DESK_ROLE_LABELS,
  DESK_VOICE_LABELS,
  deskAvatarPreviewBinding,
  isDeskNumber,
  isDeskRoleVoice,
} from "../lib/desk-preferences";
import { deskPreferencesFor, isOlderVoiceSnapshot } from "../lib/desk-voice-presentation";
import { DeskRoleAvatar } from "./DeskRoleAvatar";

type NumberField = keyof typeof DESK_NUMBER_FIELDS;
type RoleChange = NonNullable<DeskPreferencesPatch["roles"]>[DeskRole];
const NUMBER_FIELDS = Object.keys(DESK_NUMBER_FIELDS) as NumberField[];
const VOICE_OPTIONS = Object.keys(DESK_VOICE_LABELS).filter(isDeskRoleVoice);
const AUDITION_TEXT = "你好，我是你的 AI Desk 助手。";
const MAX_AVATAR_BYTES = 256 * 1024;
const FIELD = "rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2 py-1.5 text-xs text-[#27362d]";
const BUTTON = "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#cdd2c9] bg-[#fffefa] px-2.5 py-1.5 text-xs font-medium text-[#27362d] hover:bg-[#edf2e9] disabled:opacity-50";

function readImageDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("invalid_file"));
    reader.readAsDataURL(file);
  });
}

function DeskVoiceAudition({ adminToken }: { adminToken: string }) {
  const [selectedVoice, setSelectedVoice] = useState<DeskRoleVoice>("macos");
  const [audioUrl, setAudioUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const request = useRef<AbortController | undefined>(undefined);
  const audio = useRef<HTMLAudioElement>(null);
  const urlRef = useRef<string | undefined>(undefined);
  const utteranceRef = useRef<SpeechSynthesisUtterance | undefined>(undefined);

  function stopAudition() {
    request.current?.abort();
    request.current = undefined;
    audio.current?.pause();
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = undefined;
    if (utteranceRef.current) window.speechSynthesis.cancel();
    utteranceRef.current = undefined;
  }

  useEffect(() => {
    window.speechSynthesis?.getVoices();
    return stopAudition;
  }, []);

  useEffect(() => {
    const element = audio.current;
    return () => element?.pause();
  }, [audioUrl]);

  function resetAudition() {
    stopAudition();
    setAudioUrl(undefined);
    setBusy(false);
    setFeedback("");
  }

  async function audition() {
    resetAudition();
    if (selectedVoice === "macos") {
      const voices = window.speechSynthesis?.getVoices().filter((voice) =>
        voice.localService && voice.lang.toLowerCase().replace("_", "-") === "zh-cn",
      );
      const voice = voices?.find((item) => /ting.?ting|婷婷/i.test(item.name)) ?? voices?.[0];
      if (!voice) {
        setFeedback("当前浏览器暂未提供本机中文语音");
        return;
      }
      const utterance = new SpeechSynthesisUtterance(AUDITION_TEXT);
      utterance.lang = "zh-CN";
      utterance.voice = voice;
      utteranceRef.current = utterance;
      setBusy(true);
      utterance.onend = () => {
        if (utteranceRef.current !== utterance) return;
        utteranceRef.current = undefined;
        setBusy(false);
      };
      utterance.onerror = () => {
        if (utteranceRef.current !== utterance) return;
        utteranceRef.current = undefined;
        setBusy(false);
        setFeedback("本机中文语音暂不可用");
      };
      window.speechSynthesis.speak(utterance);
      return;
    }

    const operation = new AbortController();
    request.current = operation;
    setBusy(true);
    try {
      const blob = await fetchVoiceAudition(selectedVoice, AUDITION_TEXT, adminToken, operation.signal);
      if (operation.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      setAudioUrl(url);
    } catch {
      if (!operation.signal.aborted) setFeedback("试听暂不可用，请核对本地会话或语音服务状态");
    } finally {
      if (request.current === operation) {
        request.current = undefined;
        setBusy(false);
      }
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-[#dfe4dc] pt-3">
      <label className="text-xs font-medium text-[#2d3e36]" htmlFor="desk-audition-voice">试听音色</label>
      <select id="desk-audition-voice" className={`${FIELD} w-auto`} value={selectedVoice} onChange={(event) => {
        const voice = event.currentTarget.value;
        if (!isDeskRoleVoice(voice)) return;
        resetAudition();
        setSelectedVoice(voice);
      }}>
        {VOICE_OPTIONS.map((voice) => <option key={voice} value={voice}>{DESK_VOICE_LABELS[voice]}</option>)}
      </select>
      <button type="button" className={BUTTON} disabled={selectedVoice !== "macos" && !adminToken}
        onClick={() => busy ? resetAudition() : void audition()}>
        <Volume2 className="size-3.5" aria-hidden="true" />
        {busy ? "停止试听" : "试听"}
      </button>
      {audioUrl && (
        <audio key={audioUrl} ref={audio} aria-label="角色音色试听" className="h-8 w-60 max-w-full"
          src={audioUrl} controls autoPlay onError={() => setFeedback("试听音频无法播放")} />
      )}
      <span role="status" className="text-xs text-[#795c40]">{feedback}</span>
    </div>
  );
}

export function ConsoleDeskPreferences({ voice, adminToken }: { voice?: VoiceSnapshot; adminToken: string }) {
  const token = adminToken.trim();
  const [reloaded, setReloaded] = useState<VoiceSnapshot>();
  const preferences = deskPreferencesFor(reloaded && !isOlderVoiceSnapshot(voice, reloaded) ? reloaded : voice);
  const [numericEdits, setNumericEdits] = useState<Partial<Record<NumberField, string>>>({});
  const [motionEdit, setMotionEdit] = useState<boolean>();
  const [roleEdits, setRoleEdits] = useState<DeskPreferencesPatch["roles"]>();
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string }>();
  const edits = Boolean(Object.keys(numericEdits).length || motionEdit !== undefined || Object.keys(roleEdits ?? {}).length);

  function editRole(role: DeskRole, change: RoleChange) {
    setRoleEdits((previous) => ({ ...previous, [role]: { ...previous?.[role], ...change } }));
  }

  async function refreshAfterSave(): Promise<boolean> {
    try {
      setReloaded(await fetchVoiceSnapshot());
      return true;
    } catch {
      return false;
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || saving || !edits) return;

    const update: DeskPreferencesPatch = {};
    for (const field of NUMBER_FIELDS) {
      const raw = numericEdits[field];
      if (raw === undefined) continue;
      const value = Number(raw);
      if (!raw.trim() || !isDeskNumber(field, value)) {
        const { label, min, max } = DESK_NUMBER_FIELDS[field];
        setFeedback({ ok: false, text: `${label}需在 ${min}–${max} 之间` });
        return;
      }
      update[field] = value;
    }
    if (motionEdit !== undefined) update.bubbleMotion = motionEdit;
    if (roleEdits) update.roles = roleEdits;

    setSaving(true);
    setFeedback(undefined);
    try {
      const result = await updateDeskPreferences(update, token);
      if (!result.ok) {
        setFeedback({ ok: false, text: result.message });
        return;
      }
      const refreshed = await refreshAfterSave();
      if (refreshed) {
        setNumericEdits({});
        setMotionEdit(undefined);
        setRoleEdits(undefined);
      }
      setFeedback({ ok: refreshed, text: refreshed ? "副屏设置已保存" : "设置已保存，暂时无法重新读取" });
    } finally {
      setSaving(false);
    }
  }

  async function upload(role: DeskRole, file?: File) {
    if (!file || !token || saving) return;
    if (file.type !== "image/png" && file.type !== "image/webp") {
      setFeedback({ ok: false, text: "请选择 PNG 或 WebP 图片" });
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setFeedback({ ok: false, text: "形象图片限 256 KB" });
      return;
    }
    setSaving(true);
    setFeedback(undefined);
    try {
      const dataUrl = await readImageDataUrl(file);
      const result = await uploadDeskAvatar(role, dataUrl, token);
      if (!result.ok) {
        setFeedback({ ok: false, text: result.message });
        return;
      }
      const refreshed = await refreshAfterSave();
      setRoleEdits((previous) => {
        if (!previous?.[role]) return previous;
        const { avatar, ...voiceEdit } = previous[role];
        const updated = { ...previous };
        if (voiceEdit.voice) updated[role] = voiceEdit;
        else delete updated[role];
        return updated;
      });
      setFeedback({ ok: refreshed, text: refreshed ? "自定义形象已保存" : "形象已保存，暂时无法重新读取" });
    } catch {
      setFeedback({ ok: false, text: "无法读取这张图片" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="desk-preferences-heading" className="space-y-3 rounded-xl border border-[#dfe4dc] bg-[#fafbf7] p-4">
      <h3 id="desk-preferences-heading" className="flex items-center gap-1.5 text-sm font-semibold text-[#2d3e36]">
        <SlidersHorizontal className="size-4" aria-hidden="true" />
        副屏显示与角色
      </h3>
      <form onSubmit={(event) => void save(event)} className="space-y-3">
        <fieldset disabled={!token || saving} className="grid grid-cols-2 items-end gap-2 disabled:opacity-65 lg:grid-cols-4">
          {NUMBER_FIELDS.map((field) => {
            const { label, min, max } = DESK_NUMBER_FIELDS[field];
            return (
              <label key={field} className="grid gap-1 text-xs text-[#3c4d43]">
                {label}
                <input
                  className={`${FIELD} w-full`}
                  type="number"
                  required
                  min={min}
                  max={max}
                  step="any"
                  value={numericEdits[field] ?? preferences[field]}
                  onChange={(event) => setNumericEdits({ ...numericEdits, [field]: event.currentTarget.value })}
                />
              </label>
            );
          })}
          <label className="flex min-h-8 items-center gap-2 text-xs text-[#3c4d43]">
            <input type="checkbox" checked={motionEdit ?? preferences.bubbleMotion}
              onChange={(event) => setMotionEdit(event.currentTarget.checked)} />
            气泡上浮
          </label>
        </fieldset>
        <fieldset disabled={!token || saving} className="grid grid-cols-1 gap-2 disabled:opacity-65 min-[560px]:grid-cols-2 lg:grid-cols-4">
          {DESK_ROLES.map((role) => {
            const saved = preferences.roles[role];
            const binding = { ...saved, ...roleEdits?.[role] };
            const label = DESK_ROLE_LABELS[role];
            return (
              <div key={role} className="space-y-2 rounded-lg border border-[#dfe4dc] bg-[#f3f6ef] p-2.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#2d3e36]">
                  <DeskRoleAvatar
                    role={role}
                    binding={deskAvatarPreviewBinding(saved, binding)}
                    className="size-12 rounded-md bg-[#25302a] p-1"
                  />
                  {label}
                </div>
                <label className="grid gap-1 text-xs text-[#3c4d43]">
                  形象
                  <select className={`${FIELD} w-full`} aria-label={`${label}角色形象`} value={binding.avatar}
                    onChange={(event) => editRole(role, { avatar: event.currentTarget.value as DeskRolePreferences["avatar"] })}>
                    {DESK_ROLES.map((avatar) => <option key={avatar} value={avatar}>{DESK_ROLE_LABELS[avatar]}机器人</option>)}
                    {(saved.avatarRevision || saved.avatar === "custom") && <option value="custom">已上传形象</option>}
                  </select>
                </label>
                <label className="grid gap-1 text-xs text-[#3c4d43]">
                  音色
                  <select className={`${FIELD} w-full`} aria-label={`${label}角色音色`} value={binding.voice} onChange={(event) => {
                    const voice = event.currentTarget.value;
                    if (isDeskRoleVoice(voice)) editRole(role, { voice });
                  }}>
                    {VOICE_OPTIONS.map((voice) => <option key={voice} value={voice}>{DESK_VOICE_LABELS[voice]}</option>)}
                  </select>
                </label>
                <label className={`${BUTTON} relative w-full focus-within:outline`}>
                  <ImagePlus className="size-3.5" aria-hidden="true" />
                  上传 PNG / WebP
                  <input type="file" accept="image/png,image/webp" aria-label={`上传${label}角色形象`}
                    aria-describedby="desk-avatar-upload-requirements"
                    className="absolute inset-0 opacity-0 enabled:cursor-pointer"
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = "";
                      void upload(role, file);
                    }} />
                </label>
              </div>
            );
          })}
        </fieldset>
        <p id="desk-avatar-upload-requirements" className="text-xs text-[#3c4d43]">形象图片最大 512×512 像素、256 KB</p>
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className={BUTTON} disabled={!token || saving || !edits}>保存副屏设置</button>
          {!token && <span className="text-xs text-[#795c40]">填写本地管理员令牌后可修改设置</span>}
          {feedback && <span role="status" className={`text-xs ${feedback.ok ? "text-[#315744]" : "text-[#8a3f19]"}`}>{feedback.text}</span>}
        </div>
      </form>
      <DeskVoiceAudition adminToken={token} />
    </section>
  );
}
