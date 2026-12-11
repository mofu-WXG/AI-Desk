export const VISION_REMINDER_INTERVALS = { free: 600, relaxed: 300, strict: 180, hell: 90 } as const;
export const VISION_REMINDER_LABELS = { free: "自在", relaxed: "宽松", strict: "严格", hell: "地狱" } as const;

// Mirrors VisionReminderLevel in the native posture evaluator.
export const VISION_POSTURE_PROFILES = {
  free: { tooCloseIncrease: 0.35, forwardLeanDelta: null, shoulderAngleDeg: null, headTiltDeg: null, headLowDrop: null, proximitySeconds: 40 },
  relaxed: { tooCloseIncrease: 0.28, forwardLeanDelta: 0.30, shoulderAngleDeg: null, headTiltDeg: null, headLowDrop: null, proximitySeconds: 20 },
  strict: { tooCloseIncrease: 0.22, forwardLeanDelta: 0.24, shoulderAngleDeg: 14, headTiltDeg: null, headLowDrop: 0.35, proximitySeconds: 20 },
  hell: { tooCloseIncrease: 0.16, forwardLeanDelta: 0.18, shoulderAngleDeg: 10, headTiltDeg: 15, headLowDrop: 0.25, proximitySeconds: 20 },
} as const;
