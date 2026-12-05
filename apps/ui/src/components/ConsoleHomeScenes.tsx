import type { HomeSceneId, HomeSceneResult } from "@ai-desk/shared";
import { useEffect, useState } from "react";
import { fetchHomeSceneAvailability, runHomeScene } from "../lib/api";
import { formatHomeDeviceReading } from "../lib/smart-home";

const scenes = [
  { id: "work", label: "工作场景" },
  { id: "sleep", label: "睡眠场景" },
] as const;

export function ConsoleHomeScenes({ adminToken, onComplete }: {
  adminToken: string;
  onComplete: () => Promise<boolean>;
}) {
  const [availability, setAvailability] = useState<Record<HomeSceneId, boolean>>();
  const [active, setActive] = useState<HomeSceneId>();
  const [result, setResult] = useState<HomeSceneResult>();
  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    const abort = new AbortController();
    void fetchHomeSceneAvailability(abort.signal).then(setAvailability).catch(() => {
      if (!abort.signal.aborted) setFeedback("无法读取场景配置");
    });
    return () => abort.abort();
  }, []);

  async function run(scene: HomeSceneId) {
    setActive(scene);
    setResult(undefined);
    setFeedback("");
    try {
      setResult(await runHomeScene(scene, adminToken));
      await onComplete();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "场景结果暂时无法确认");
    } finally {
      setActive(undefined);
    }
  }

  return (
    <section className="rounded-2xl border border-[#d6dbd3] bg-[#fffefa] p-5 space-y-3">
      <h2 className="font-bold text-base">家居场景</h2>
      {!adminToken && <p className="text-xs text-[#5b6864]">输入本地管理员令牌后可执行。</p>}
      <div className="flex flex-wrap gap-2">
        {scenes.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            disabled={!adminToken || !availability?.[id] || active !== undefined}
            onClick={() => void run(id)}
            className="rounded-lg border border-[#cdd2c9] px-3 py-1.5 text-xs font-medium hover:bg-[#eef0e8] disabled:opacity-45"
          >
            {label}{active === id ? "（执行中）" : availability?.[id] === false ? "（未配置）" : ""}
          </button>
        ))}
      </div>
      {feedback && <p role="status" className="text-xs">{feedback}</p>}
      {result?.status === "finished" ? (
        <ol aria-label="场景执行结果" className="list-decimal pl-5 space-y-1 text-sm">
          {result.steps.map(({ step, message, device }) => {
            const reading = device && formatHomeDeviceReading(device);
            return (
              <li key={step}>
                {message}
                {reading && <p className="text-xs text-[#5b6864]">{[reading.primary, reading.secondary].filter(Boolean).join(" · ")}</p>}
              </li>
            );
          })}
        </ol>
      ) : result && <p role="status" className="text-sm">{result.message}</p>}
    </section>
  );
}
