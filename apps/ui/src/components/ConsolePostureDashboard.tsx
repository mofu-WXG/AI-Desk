import type { VisionActiveMode, VisionSnapshot } from "@ai-desk/shared";
import { Activity, AlertTriangle, CheckCircle2, HelpCircle } from "lucide-react";
import { postureIssueLabel, visionModeLabel, visionReminderLevelLabel } from "../lib/format";
import {
  computeSilhouetteGeometry,
  evaluatePostureGauges,
  missingKeypointLabel,
  resolveActiveBaseline,
  type PostureGaugeItem,
} from "../lib/posture-visual";

function GaugeBar({ item }: { item: PostureGaugeItem }) {
  const fillColor = !item.available
    ? "bg-[#b9c2b8]"
    : item.exceeded
      ? "bg-[#c85525]"
      : item.ratioToLimit >= 0.75
        ? "bg-[#c78620]"
        : "bg-[#3c824c]";

  // Map 0..1.5 ratio onto 0..100% track width so threshold boundary sits at 66.7% (one-sided)
  // or center +/- 33.3% (symmetric: safe zone is 16.7% .. 83.3%).
  const dotPercent = item.symmetric
    ? Math.max(2, Math.min(98, 50 + (item.signedRatio / 1.5) * 48))
    : Math.max(2, Math.min(98, (item.ratioToLimit / 1.5) * 96));

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-[#223229]">
          {item.label}
          {item.enabled && item.exceeded && (
            <span className="ml-1.5 rounded bg-[#fff0e4] px-1.5 py-0.5 text-[10px] font-semibold text-[#8a3f19]">
              已超标
            </span>
          )}
        </span>
        <span className="font-mono-tabular text-[11px] text-[#4b5b52]">{item.currentText}</span>
      </div>

      {item.enabled && <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-[#e6ebe3]">
        {item.symmetric ? (
          <>
            {/* Green safe band [-1.0 .. +1.0] -> [18% .. 82%] */}
            <div className="absolute inset-y-0 left-[18%] right-[18%] bg-[#d7ead9]" />
            {/* Center standard tick */}
            <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-[#2d5a38]/60" />
          </>
        ) : (
          <>
            {/* Green safe band [0 .. 1.0] -> [0% .. 64%] */}
            <div className="absolute inset-y-0 left-0 w-[64%] bg-[#d7ead9]" />
            {/* Threshold line at 64% */}
            <div className="absolute inset-y-0 left-[64%] w-[1.5px] bg-[#c85525]/55" />
          </>
        )}

        {item.available && (
          <div
            className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-xs transition-all duration-300 ${fillColor}`}
            style={{ left: `${dotPercent}%` }}
          />
        )}
      </div>}

      <div className="flex items-center justify-between text-[10px] text-[#66746c]">
        <span>{item.standardText}</span>
        <span>{item.limitText}</span>
      </div>
    </div>
  );
}

export function ConsolePostureDashboard({ vision }: { vision?: VisionSnapshot }) {
  const activeMode: VisionActiveMode = vision?.mode === "homework" ? "homework" : "computer";
  const isOff = !vision || vision.mode === "off";
  const baseline = resolveActiveBaseline(activeMode, vision?.calibrations[activeMode]);
  const live = !isOff ? vision?.liveMetrics : null;
  const level = vision?.settings.reminderLevels ? vision.settings.reminderLevels[activeMode] ?? "relaxed" : undefined;
  const gauges = evaluatePostureGauges(activeMode, baseline, live, level, vision?.settings.forwardDirections?.[activeMode]);
  const { standard, current } = computeSilhouetteGeometry(activeMode, baseline, live);

  const hasIssues = Boolean(live && live.activeIssues.length > 0);
  const currentStroke = !current
    ? "#94a098"
    : live?.stage === "voice" || live?.stage === "visual" || hasIssues
      ? "#c85525"
      : "#2a7b42";

  const visualThreshold = live?.visualThresholdSec ?? vision?.settings[activeMode].alertDelaySec ?? 12;
  const voiceThreshold =
    live?.voiceThresholdSec ??
    visualThreshold + (vision?.settings[activeMode].voiceEscalationSec ?? 12);
  const issueSec = live?.issueDurationSec ?? 0;
  const progressPct = voiceThreshold > 0 ? Math.min(100, (issueSec / voiceThreshold) * 100) : 0;
  const visualMarkPct = voiceThreshold > 0 ? Math.min(95, (visualThreshold / voiceThreshold) * 100) : 50;

  return (
    <section
      aria-label="坐姿标准与实时姿态图形仪"
      className="min-w-0 space-y-3 rounded-xl border border-[#d6e0d4] bg-[#f8fbf7] p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Activity className="h-4 w-4 text-[#2d4a3a]" />
          <h3 className="text-sm font-semibold text-[#203028]">
            实时姿态图形仪（{visionModeLabel(activeMode)}{level ? ` · ${visionReminderLevelLabel(level)}` : ""}）
          </h3>
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              baseline.isCalibrated
                ? "border-[#b8d2bc] bg-[#e5f3e7] text-[#1f4d2b]"
                : "border-[#e8bf98] bg-[#fff4e8] text-[#8a3f19]"
            }`}
          >
            {baseline.isCalibrated ? (
              <>
                <CheckCircle2 className="h-3 w-3" />
                已使用 3 秒个人校准标准
              </>
            ) : (
              <>
                <AlertTriangle className="h-3 w-3" />
                系统默认基准（建议先点 3 秒校准）
              </>
            )}
          </span>
        </div>

        <div className="flex items-center gap-2 text-[11px] font-mono-tabular text-[#536359]">
          {level && live?.appliedReminderLevel && live.appliedReminderLevel !== level && (
            <span role="status">档位已保存，等待摄像头应用</span>
          )}
          {live?.partialPose ? (
            <span>部分识别 · 在席</span>
          ) : live && live.confidence > 0 ? (
            <span>骨架置信度 {Math.round(live.confidence * 100)}%</span>
          ) : (
            <span>{isOff ? "请先开启电脑或写作业模式" : "等待有效骨架识别"}</span>
          )}
        </div>
      </div>

      {vision?.reason === "没有看清坐姿" && (
        <p
          role="alert"
          className="rounded-lg border border-[#e8bf98] bg-[#fff0e4] px-3 py-2 text-xs text-[#8a3f19]"
        >
          上次 3 秒校准未看清坐姿（未能稳定识别双肩与头部关键点），基准未保存。请用下方「Mac mini 本机 Brio 505 校准画面」确认上半身完整入镜后重新点击「开始 3 秒校准」。
        </p>
      )}

      {activeMode === "homework" && (
        <p className="rounded-lg border border-[#d6e0d4] bg-[#f4f8f2] px-3 py-1.5 text-xs text-[#2d4536]">
          写作业模式允许正常低头俯身写字，不单独触发低头告警；上下低头/抬头仅用于判断护眼休息进度，具体触发阈值与语音间隔以当前提醒档位为准。
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[290px_1fr]">
        {/* Left: Dual-Layer SVG Standard vs Live Silhouette */}
        <div className="flex flex-col items-center justify-between gap-2 rounded-xl border border-[#dce3d9] bg-[#fffefa] p-3">
          <div className="flex w-full items-center justify-between text-[11px] text-[#56665d]">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-0.5 w-4 border-t-2 border-dashed border-[#2c7a43]" />
              校准标准
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                className="inline-block h-2 w-2 rounded-full"
                style={{ backgroundColor: currentStroke }}
              />
              {current ? (hasIssues ? "实时姿态（偏差）" : "实时姿态（端正）") : live?.partialPose ? "实时姿态（部分识别）" : "未识别姿态"}
            </span>
          </div>

          <svg
            viewBox="0 0 280 220"
            className="h-[205px] w-full max-w-[280px]"
            role="img"
            aria-label="坐姿标准虚线与实时姿态实线对比图"
          >
            {/* Subtle desk reference line */}
            <line x1="20" y1="202" x2="260" y2="202" stroke="#dfe5dc" strokeWidth="1.5" />
            <text x="26" y="196" fill="#8b9890" fontSize="10">
              桌面参考线
            </text>

            {/* Standard Baseline Silhouette (Green Dashed) */}
            <g
              stroke="#2c7a43"
              strokeOpacity="0.65"
              strokeWidth="2"
              strokeDasharray="5 4"
              fill="rgba(44, 122, 67, 0.06)"
            >
              <ellipse
                cx={standard.headCx}
                cy={standard.headCy}
                rx={standard.headRx}
                ry={standard.headRy}
              />
              <line
                x1={standard.headCx}
                y1={standard.headCy + standard.headRy}
                x2={standard.neckX}
                y2={standard.neckY}
              />
              <path
                d={`M ${standard.leftShoulderX} ${standard.leftShoulderY} Q ${standard.neckX} ${standard.neckY} ${standard.rightShoulderX} ${standard.rightShoulderY}`}
              />
              <line
                x1={standard.leftShoulderX}
                y1={standard.leftShoulderY}
                x2={standard.leftShoulderX + 10}
                y2={200}
              />
              <line
                x1={standard.rightShoulderX}
                y1={standard.rightShoulderY}
                x2={standard.rightShoulderX - 10}
                y2={200}
              />
            </g>

            {/* Current Live Silhouette (Solid Colored) */}
            {current && (
              <g
                stroke={currentStroke}
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
                fill={hasIssues ? "rgba(200, 85, 37, 0.10)" : "rgba(42, 123, 66, 0.10)"}
              >
                <g transform={`rotate(${current.headTiltDeg.toFixed(1)} ${current.headCx.toFixed(1)} ${current.headCy.toFixed(1)})`}>
                  <ellipse
                    cx={current.headCx}
                    cy={current.headCy}
                    rx={current.headRx}
                    ry={current.headRy}
                  />
                  {/* Subtle eye-level bar to make head tilt immediately legible */}
                  <line
                    x1={current.headCx - current.headRx * 0.45}
                    y1={current.headCy - 2}
                    x2={current.headCx + current.headRx * 0.45}
                    y2={current.headCy - 2}
                    strokeWidth="2"
                  />
                </g>
                <line
                  x1={current.headCx}
                  y1={current.headCy + current.headRy}
                  x2={current.neckX}
                  y2={current.neckY}
                />
                <path
                  d={`M ${current.leftShoulderX} ${current.leftShoulderY} Q ${current.neckX} ${current.neckY} ${current.rightShoulderX} ${current.rightShoulderY}`}
                  fill="none"
                />
                <circle cx={current.leftShoulderX} cy={current.leftShoulderY} r="4" fill={currentStroke} />
                <circle cx={current.rightShoulderX} cy={current.rightShoulderY} r="4" fill={currentStroke} />
                <line
                  x1={current.leftShoulderX}
                  y1={current.leftShoulderY}
                  x2={current.leftShoulderX + 10}
                  y2={200}
                />
                <line
                  x1={current.rightShoulderX}
                  y1={current.rightShoulderY}
                  x2={current.rightShoulderX - 10}
                  y2={200}
                />
              </g>
            )}
          </svg>

          {/* Diagnostic caption under figure */}
          {isOff ? (
            <p className="text-center text-[11px] text-[#5b6864]">
              开启「电脑模式」或「写作业模式」后开始实时绘制姿态对比。
            </p>
          ) : live?.partialPose ? (
            <div className="rounded-lg border border-[#e5d9c3] bg-[#fff9ef] px-2.5 py-1.5 text-[11px] text-[#7a4b16]">
              {live.missingKeypoints?.length
                ? `未看清${live.missingKeypoints.map(missingKeypointLabel).join("、")}。`
                : "双肩投影过近，肩线暂不可测。"}
              {hasIssues && `当前偏差 · ${live.activeIssues.map((issue) => issue === "slouch" ? "头部前伸" : postureIssueLabel(issue)).join("、")}`}
              {level && level !== "free" && !vision?.calibrations[activeMode]?.headForward && " 完成一次 3 秒校准后可启用遮挡时的头部前伸检测。"}
            </div>
          ) : !current ? (
            <div className="flex flex-col gap-1 rounded-lg border border-[#e5d9c3] bg-[#fff9ef] px-2.5 py-1.5 text-[11px] text-[#7a4b16]">
              <div className="flex items-start gap-1.5">
                <HelpCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{live?.missingKeypoints?.length
                  ? `当前未看清${live.missingKeypoints.map(missingKeypointLabel).join("、")}。`
                  : "正在确认坐姿。"}</span>
              </div>
              {hasIssues && live && (
                <div className="flex flex-wrap justify-center gap-1">
                  {live.activeIssues.map((issue) => (
                    <span
                      key={issue}
                      className="rounded-full border border-[#e8bf98] bg-[#fff0e4] px-2 py-0.5 text-[11px] font-medium text-[#8a3f19]"
                    >
                      {postureIssueLabel(issue)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ) : hasIssues && live ? (
            <div className="flex flex-wrap justify-center gap-1">
              {live.activeIssues.map((issue) => (
                <span
                  key={issue}
                  className="rounded-full border border-[#e8bf98] bg-[#fff0e4] px-2 py-0.5 text-[11px] font-medium text-[#8a3f19]"
                >
                  {postureIssueLabel(issue)}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-center text-[11px] font-medium text-[#226434]">
              {level && !baseline.isCalibrated ? "等待个人坐姿校准" : "当前未触发坐姿提醒"}
            </p>
          )}
        </div>

        {/* Right: 5 Transparent Threshold Gauges + Escalation Progress */}
        <div className="flex flex-col justify-between gap-3 rounded-xl border border-[#dce3d9] bg-[#fffefa] p-3.5">
          <div className="space-y-3">
            {gauges.map((item) => (
              <GaugeBar key={item.key} item={item} />
            ))}
          </div>

          {/* Live Alert & Voice Escalation Progress */}
          {(!level || hasIssues) && <div className="space-y-1.5 border-t border-[#e6ebe3] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[#23332b]">屏幕 / 语音提醒升级进度</span>
              <span className="font-mono-tabular text-[11px] text-[#4b5b52]">
                {live?.stage === "cooldown"
                  ? `冷却中 · 剩余 ${Math.ceil(live.cooldownRemainingSec)} 秒`
                  : `已持续 ${issueSec.toFixed(1)}s / 出屏 ${visualThreshold}s / 语音 ${voiceThreshold}s`}
              </span>
            </div>
            <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-[#e6ebe3]">
              <div
                className={`h-full transition-all duration-300 ${
                  live?.stage === "cooldown"
                    ? "bg-[#6b8677]"
                    : issueSec >= visualThreshold
                      ? "bg-[#c85525]"
                      : "bg-[#d69128]"
                }`}
                style={{ width: `${live?.stage === "cooldown" ? 100 : progressPct}%` }}
              />
              {/* Visual threshold tick */}
              <div
                className="absolute inset-y-0 w-[2px] bg-[#23332b]/50"
                style={{ left: `${visualMarkPct}%` }}
                title={`副屏视觉提醒阈值 ${visualThreshold} 秒`}
              />
            </div>
            <div className="flex items-center justify-between text-[10px] text-[#66746c]">
              <span>0s 端正</span>
              <span>{visualThreshold}s 副屏提醒</span>
              <span>{voiceThreshold}s 语音提醒阈值</span>
            </div>
          </div>}
        </div>
      </div>
    </section>
  );
}
