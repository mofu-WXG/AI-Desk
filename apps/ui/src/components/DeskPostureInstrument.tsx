import type { VisionActiveMode, VisionSnapshot } from "@ai-desk/shared";
import {
  postureIssueLabel,
  visionGoodPosturePercent,
  visionModeLabel,
  visionPostureStateLabel,
  visionReminderLevelLabel,
  visionStudyFocusedMinutes,
  visionStudyRemainingSeconds,
} from "../lib/format";
import {
  computeSilhouetteGeometry,
  evaluatePostureGauges,
  missingKeypointLabel,
  resolveActiveBaseline,
  type PostureGaugeItem,
} from "../lib/posture-visual";

export interface DeskPostureInstrumentProps {
  vision: VisionSnapshot;
  onSwitchToNormal: () => void;
}

type GaugeTone = "muted" | "good" | "warning" | "alert";

function isAwayFromSeat(vision: VisionSnapshot): boolean {
  if (vision.seatState === "left_seat" || vision.seatState === "out_of_frame") return true;
  if (vision.seatState !== undefined) return false;
  return vision.presence === "away";
}

function gaugeDotColor(item: PostureGaugeItem): string {
  if (!item.available) return "#6c7b72";
  if (item.exceeded) return "#ff8c52";
  if (item.ratioToLimit >= 0.75) return "#fbbf67";
  return "#7cf29f";
}

function gaugeDotPercent(item: PostureGaugeItem): number {
  if (!item.available) return item.symmetric ? 50 : 2;
  if (item.symmetric) {
    return Math.max(2, Math.min(98, 50 + (item.signedRatio / 1.5) * 48));
  }
  return Math.max(2, Math.min(98, (item.ratioToLimit / 1.5) * 96));
}

function gaugeDotGlow(color: string): string {
  if (color === "#ff8c52") return "rgba(255,140,82,0.55)";
  if (color === "#fbbf67") return "rgba(251,191,103,0.5)";
  if (color === "#7cf29f") return "rgba(124,242,159,0.5)";
  return "rgba(108,123,114,0.35)";
}

function DeskGaugeRow({ item, dense }: { item: PostureGaugeItem; dense: boolean }) {
  const dotColor = gaugeDotColor(item);
  const dotPercent = gaugeDotPercent(item);
  return (
    <div
      className="min-w-0"
      title={dense ? `${item.label} · ${item.standardText} · ${item.limitText}` : undefined}
    >
      <div className="flex items-baseline justify-between gap-[0.7cqw] leading-none">
        <span className="flex min-w-0 items-center gap-[0.45cqw]">
          <span className="truncate text-[1.45cqw] font-medium text-[#dbe7dc]">{item.label}</span>
          {item.exceeded && (
            <span className="shrink-0 rounded-[0.35cqw] border border-[#7a432c] bg-[#3a2016] px-[0.45cqw] py-[0.12cqw] text-[0.95cqw] font-semibold leading-none text-[#ffb18a]">
              已超标
            </span>
          )}
        </span>
        <span className="font-mono-tabular shrink-0 max-w-[56%] truncate text-[1.15cqw] leading-none text-[#adc0b2]">
          {item.currentText}
        </span>
      </div>
      <div className="relative mt-[0.34cqw] h-[1.05cqw] min-h-[7px] w-full">
        <div className="absolute inset-0 overflow-hidden rounded-full bg-[#212e26]">
          {item.symmetric ? (
            <>
              <div className="absolute inset-y-0 left-[18%] right-[18%] bg-[#254d34]" />
              <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-[#67d88f]/60" />
            </>
          ) : (
            <>
              <div className="absolute inset-y-0 left-0 w-[64%] bg-[#254d34]" />
              <div className="absolute inset-y-0 left-[64%] w-[1.5px] bg-[#ff8c52]/75" />
            </>
          )}
        </div>
        <span
          aria-hidden="true"
          className="absolute top-1/2 h-[1.45cqw] min-h-[9px] w-[1.45cqw] min-w-[9px] -translate-x-1/2 -translate-y-1/2 rounded-full border-[0.22cqw] border-[#0f1613] transition-[left] duration-300"
          style={{
            left: `${dotPercent}%`,
            backgroundColor: dotColor,
            boxShadow: `0 0 0.8cqw ${gaugeDotGlow(dotColor)}`,
          }}
        />
      </div>
      {!dense && (
        <div className="mt-[0.24cqw] flex items-center justify-between gap-[0.6cqw] text-[0.95cqw] leading-none text-[#7d9184]">
          <span className="truncate">{item.standardText}</span>
          <span className="truncate">{item.limitText}</span>
        </div>
      )}
    </div>
  );
}

function SilhouetteGroup({
  pose,
  stroke,
  strokeOpacity,
  strokeWidth,
  strokeDasharray,
  fill,
  showJoints = false,
}: {
  pose: ReturnType<typeof computeSilhouetteGeometry>["standard"];
  stroke: string;
  strokeOpacity: number;
  strokeWidth: number;
  strokeDasharray?: string;
  fill: string;
  showJoints?: boolean;
}) {
  return (
    <g
      stroke={stroke}
      strokeOpacity={strokeOpacity}
      strokeWidth={strokeWidth}
      strokeDasharray={strokeDasharray}
      strokeLinecap="round"
      strokeLinejoin="round"
      fill={fill}
    >
      <g
        transform={`rotate(${pose.headTiltDeg.toFixed(1)} ${pose.headCx.toFixed(1)} ${pose.headCy.toFixed(1)})`}
      >
        <ellipse cx={pose.headCx} cy={pose.headCy} rx={pose.headRx} ry={pose.headRy} />
        {showJoints && (
          <line
            x1={pose.headCx - pose.headRx * 0.45}
            y1={pose.headCy - 2}
            x2={pose.headCx + pose.headRx * 0.45}
            y2={pose.headCy - 2}
            strokeWidth={2}
          />
        )}
      </g>
      <line x1={pose.headCx} y1={pose.headCy + pose.headRy} x2={pose.neckX} y2={pose.neckY} />
      <path
        d={`M ${pose.leftShoulderX} ${pose.leftShoulderY} Q ${pose.neckX} ${pose.neckY} ${pose.rightShoulderX} ${pose.rightShoulderY}`}
        fill="none"
      />
      {showJoints && (
        <>
          <circle cx={pose.leftShoulderX} cy={pose.leftShoulderY} r="4" fill={stroke} stroke="none" />
          <circle cx={pose.rightShoulderX} cy={pose.rightShoulderY} r="4" fill={stroke} stroke="none" />
        </>
      )}
      <line
        x1={pose.leftShoulderX}
        y1={pose.leftShoulderY}
        x2={pose.leftShoulderX + 10}
        y2={200}
      />
      <line
        x1={pose.rightShoulderX}
        y1={pose.rightShoulderY}
        x2={pose.rightShoulderX - 10}
        y2={200}
      />
    </g>
  );
}

export function DeskPostureInstrument({ vision, onSwitchToNormal }: DeskPostureInstrumentProps) {
  const activeMode: VisionActiveMode = vision.mode === "homework" ? "homework" : "computer";
  const baseline = resolveActiveBaseline(activeMode, vision.calibrations[activeMode]);
  const level = vision.settings.reminderLevels?.[activeMode] ?? "relaxed";
  const live = vision.liveMetrics ?? null;
  const gauges = evaluatePostureGauges(
    activeMode,
    baseline,
    live,
    level,
    vision.settings.forwardDirections?.[activeMode],
  );
  const enabledGauges = gauges.filter((gauge) => gauge.enabled);
  // Four or more enabled bars leave no vertical room for limit subtitles on the
  // 800x480 / 1280x720 desk canvas, especially while an overlay card is shown.
  const denseGauges = enabledGauges.length >= 4;
  const { standard, current } = computeSilhouetteGeometry(activeMode, baseline, live);

  const away = isAwayFromSeat(vision);
  const occluded = vision.runtimeState === "occluded";
  const partialPose = live?.partialPose === true;
  const activeIssues = live?.activeIssues ?? [];
  const hasIssues = activeIssues.length > 0;
  const anyExceeded = enabledGauges.some((gauge) => gauge.exceeded);
  const anyNearLimit = enabledGauges.some((gauge) => gauge.ratioToLimit >= 0.75);

  const tone: GaugeTone = hasIssues || anyExceeded || vision.postureState === "alert" ||
    live?.stage === "visual" || live?.stage === "voice" || live?.stage === "cooldown"
    ? "alert"
    : vision.postureState === "warning" || live?.stage === "warning" || anyNearLimit
      ? "warning"
      : current
        ? "good"
        : "muted";

  const currentStroke = tone === "alert" ? "#ff8c52" : tone === "warning" ? "#fbbf67" : "#7cf29f";
  const currentFill = tone === "alert"
    ? "rgba(255,140,82,0.13)"
    : tone === "warning"
      ? "rgba(251,191,103,0.11)"
      : "rgba(124,242,159,0.10)";

  const statusLabel = away
    ? "已离席"
    : occluded
      ? "等待入镜"
      : partialPose
        ? "部分识别"
        : current
          ? hasIssues
            ? "姿态偏差"
            : "姿态端正"
          : "等待入镜";
  const statusColor = away || occluded
    ? "#6c7b72"
    : hasIssues || tone === "alert"
      ? "#ff8c52"
      : partialPose || tone === "warning"
        ? "#fbbf67"
        : current
          ? "#7cf29f"
          : "#6c7b72";

  let overlayText: string | null = null;
  if (!current) {
    if (away) {
      overlayText = "已离席";
    } else if (occluded) {
      overlayText = "镜头已遮挡";
    } else if (partialPose || (live?.missingKeypoints && live.missingKeypoints.length > 0)) {
      const missing = live?.missingKeypoints?.map(missingKeypointLabel).join(" · ");
      overlayText = missing ? `未看清：${missing}` : "部分识别 · 等待有效姿态";
    } else {
      overlayText = "等待有效姿态";
    }
  }

  const todayStats = vision.todayStats?.[activeMode];
  const goodPosturePct = visionGoodPosturePercent(todayStats);
  const seatedText = away ? "已离席" : `在席 ${Math.max(0, Math.floor(vision.seatedSeconds / 60))}分`;
  const modeTitle = `${activeMode === "homework" ? "写作业模式" : "电脑模式"} · ${visionReminderLevelLabel(level)}`;

  const visualThreshold = live?.visualThresholdSec ?? vision.settings[activeMode].alertDelaySec;
  const voiceThreshold =
    live?.voiceThresholdSec ?? visualThreshold + vision.settings[activeMode].voiceEscalationSec;
  const issueSec = live?.issueDurationSec ?? 0;
  const progressPct = voiceThreshold > 0 ? Math.min(100, (issueSec / voiceThreshold) * 100) : 0;
  const visualMarkPct = voiceThreshold > 0 ? Math.min(95, (visualThreshold / voiceThreshold) * 100) : 50;
  const cooldown = live?.stage === "cooldown";

  const study = vision.study ?? null;
  const studyFocusedMin = study ? visionStudyFocusedMinutes(study.focusedSeconds) : 0;
  const studyRemainingSec = study ? visionStudyRemainingSeconds(study.remainingSeconds) : null;
  const calmReady = Boolean(current && !hasIssues && !away && !occluded);

  return (
    <main
      aria-label="实时姿态图形仪面板"
      className="grid grid-cols-[minmax(0,0.88fr)_minmax(0,1.12fr)] grid-rows-[minmax(0,1fr)] gap-[2cqw] flex-1 min-h-0"
    >
      {/* Left column: Dual-layer standard vs live posture silhouette */}
      <section
        aria-label="实时坐姿对比图形仪"
        title={`当前模式：${visionModeLabel(vision.mode)}`}
        className="rounded-[1.1cqw] border border-[#3a4b40] bg-[#141d18] px-[1.8cqw] py-[1.4cqw] flex flex-col justify-between min-h-0 overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-[0.8cqw] text-[1.25cqw] leading-none">
          <span className="inline-flex items-center gap-[0.55cqw] text-[#a8c5b2]">
            <span
              aria-hidden="true"
              className="inline-block w-[1.9cqw] border-t-[0.22cqw] border-dashed border-[#4fd17f]"
            />
            {baseline.isCalibrated ? "校准标准" : "默认基准"}
          </span>
          <span
            className="inline-flex items-center gap-[0.5cqw] font-medium text-[#dce9df]"
            title={`当前坐姿状态：${visionPostureStateLabel(vision.postureState)}`}
          >
            <i
              aria-hidden="true"
              className="inline-block h-[0.8cqw] w-[0.8cqw] shrink-0 rounded-full"
              style={{ backgroundColor: statusColor, boxShadow: `0 0 0.65cqw ${statusColor}` }}
            />
            {statusLabel}
          </span>
        </div>

        <div className="relative flex flex-1 min-h-0 w-full items-center justify-center">
          <svg
            viewBox="0 0 280 220"
            preserveAspectRatio="xMidYMid meet"
            className="h-full w-full max-h-full flex-1 min-h-0"
            role="img"
            aria-label="实时坐姿对比图形仪"
          >
            <line x1="18" y1="202" x2="262" y2="202" stroke="#35453b" strokeWidth="1.5" />
            <text x="24" y="196" fill="#5f7266" fontSize="9">
              桌面参考线
            </text>
            <SilhouetteGroup
              pose={standard}
              stroke="#4fd17f"
              strokeOpacity={0.72}
              strokeWidth={2}
              strokeDasharray="5 4"
              fill="rgba(79,209,127,0.08)"
            />
            {current && (
              <SilhouetteGroup
                pose={current}
                stroke={currentStroke}
                strokeOpacity={1}
                strokeWidth={3}
                fill={currentFill}
                showJoints
              />
            )}
          </svg>

          {overlayText && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-[1.4cqw]">
              <div className="max-w-full rounded-[0.9cqw] border border-[#43564a] bg-[#0d1411]/92 px-[1.3cqw] py-[0.65cqw] text-center text-[1.3cqw] font-medium leading-snug text-[#dbe7dc] shadow-[0_0.4cqw_1.4cqw_rgba(0,0,0,0.35)] line-clamp-2">
                {overlayText}
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-[0.8cqw] text-[1.15cqw] leading-none">
          <span
            className={`inline-flex items-center gap-[0.45cqw] rounded-[0.45cqw] border px-[0.65cqw] py-[0.28cqw] font-medium ${
              baseline.isCalibrated
                ? "border-[#3f6b4c] bg-[#1a2f22] text-[#c7f0cf]"
                : "border-[#735d3d] bg-[#2a2318] text-[#f4d3a2]"
            }`}
          >
            {baseline.isCalibrated ? "3秒个人校准" : "系统默认基准"}
          </span>
          <span className="font-mono-tabular truncate text-[#9fb4a5]">
            {partialPose
              ? "部分识别 · 在席"
              : live && live.confidence > 0
                ? `骨架置信度 ${Math.round(live.confidence * 100)}%`
                : "等待有效骨架识别"}
          </span>
        </div>
      </section>

      {/* Right column: live posture gauges + escalation/study strip */}
      <section
        aria-label="实时姿态仪表与提醒升级"
        className="rounded-[1.1cqw] border border-[#3a4b40] bg-[#141d18] px-[1.8cqw] py-[1.2cqw] flex flex-col justify-between gap-[0.7cqw] min-h-0 overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-[0.9cqw]">
          <div className="flex min-w-0 flex-wrap items-center gap-[0.5cqw]">
            <span
              title={`当前模式：${visionModeLabel(vision.mode)}`}
              className="inline-flex items-center rounded-[0.5cqw] border border-[#4a6453] bg-[#1d2d23] px-[0.7cqw] py-[0.3cqw] text-[1.25cqw] font-semibold leading-none text-[#d8edda]"
            >
              {modeTitle}
            </span>
            {goodPosturePct !== null && (
              <span className="font-mono-tabular inline-flex items-center rounded-[0.5cqw] border border-[#3b5545] bg-[#18261d] px-[0.62cqw] py-[0.3cqw] text-[1.15cqw] leading-none text-[#b8e6c0]">
                好坐姿 {goodPosturePct}%
              </span>
            )}
            <span className="font-mono-tabular inline-flex items-center rounded-[0.5cqw] border border-[#3b5545] bg-[#18261d] px-[0.62cqw] py-[0.3cqw] text-[1.15cqw] leading-none text-[#a9c0b0]">
              {seatedText}
            </span>
          </div>
          <button
            type="button"
            onClick={onSwitchToNormal}
            aria-label="切换到正常 AI-Desk 面板"
            className="shrink-0 cursor-pointer rounded-[0.55cqw] border border-[#57755f] bg-[#203127] px-[0.85cqw] py-[0.36cqw] text-[1.25cqw] font-semibold leading-none text-[#dcf5e2] transition-colors hover:border-[#7cf29f] hover:bg-[#294233] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7cf29f]/70"
          >
            正常面板
          </button>
        </div>

        <div
          className={`flex flex-1 min-h-0 flex-col justify-center ${
            denseGauges ? "gap-[0.55cqw]" : "gap-[0.95cqw]"
          }`}
        >
          {enabledGauges.map((item) => (
            <DeskGaugeRow key={item.key} item={item} dense={denseGauges} />
          ))}
        </div>

        {live && activeIssues.length > 0 ? (
          <div
            role="status"
            aria-live="polite"
            className="shrink-0 rounded-[0.75cqw] border border-[#6d4029] bg-[#201610] px-[1cqw] py-[0.55cqw]"
          >
            <div className="flex items-center justify-between gap-[0.8cqw] leading-none">
              <div className="flex min-w-0 items-center gap-[0.42cqw]">
                {activeIssues.slice(0, 2).map((issue) => (
                  <span
                    key={issue}
                    className="truncate rounded-[0.35cqw] border border-[#8b4d30] bg-[#3a2016] px-[0.5cqw] py-[0.18cqw] text-[1.05cqw] font-semibold text-[#ffb992]"
                  >
                    {postureIssueLabel(issue)}
                  </span>
                ))}
                {activeIssues.length > 2 && (
                  <span className="shrink-0 text-[1.05cqw] font-semibold text-[#e8a27f]">
                    +{activeIssues.length - 2}
                  </span>
                )}
              </div>
              <span className="font-mono-tabular shrink-0 text-[1.05cqw] text-[#ffd2b8]">
                {cooldown
                  ? `冷却剩余 ${Math.ceil(live.cooldownRemainingSec)}s`
                  : `已持续 ${Math.ceil(issueSec)}s / 语音 ${Math.round(voiceThreshold)}s`}
              </span>
            </div>
            <div className="relative mt-[0.4cqw] h-[0.55cqw] min-h-[4px] w-full overflow-hidden rounded-full bg-[#3a2a22]">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  cooldown
                    ? "bg-[#6c7b72]"
                    : issueSec >= visualThreshold
                      ? "bg-[#ff8c52]"
                      : "bg-[#fbbf67]"
                }`}
                style={{ width: `${cooldown ? 100 : progressPct}%` }}
              />
              {!cooldown && (
                <div
                  aria-hidden="true"
                  className="absolute inset-y-0 w-[2px] bg-[#ffe3c9]/70"
                  style={{ left: `${visualMarkPct}%` }}
                />
              )}
            </div>
          </div>
        ) : activeMode === "homework" && study ? (
          <div
            role="status"
            aria-live="polite"
            className="flex shrink-0 items-center justify-between gap-[0.8cqw] rounded-[0.75cqw] border border-[#3c5f4b] bg-[#16271d] px-[1cqw] py-[0.55cqw] text-[1.15cqw] leading-none text-[#bfe9c8]"
          >
            <span className="font-medium">写作业护眼 · 专注 {studyFocusedMin} 分</span>
            <span className="font-mono-tabular text-[#e2f8e6]">
              {studyRemainingSec !== null
                ? `休息倒计时 ${studyRemainingSec} 秒`
                : "20-20-20 守护中"}
            </span>
          </div>
        ) : (
          <div
            role="status"
            aria-live="polite"
            className={`flex shrink-0 items-center justify-between gap-[0.8cqw] rounded-[0.75cqw] border px-[1cqw] py-[0.55cqw] text-[1.15cqw] font-medium leading-none ${
              calmReady
                ? "border-[#3d614b] bg-[#16271d] text-[#c8efd0]"
                : "border-[#43564a] bg-[#18221c] text-[#b8c8bc]"
            }`}
          >
            <span className="inline-flex items-center gap-[0.5cqw]">
              <i
                aria-hidden="true"
                className="inline-block h-[0.7cqw] w-[0.7cqw] rounded-full"
                style={{ backgroundColor: calmReady ? "#7cf29f" : "#6c7b72" }}
              />
              {calmReady ? "姿态端正 · 持续守护中" : "等待稳定入镜"}
            </span>
          </div>
        )}
      </section>
    </main>
  );
}
