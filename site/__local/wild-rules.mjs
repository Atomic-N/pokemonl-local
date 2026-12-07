export const strikeMoves = new Set([1, 10, 33, 98]);
export const typedStrikeMoves = new Set([...strikeMoves, 22, 40, 52, 55, 84]);
export const isCaptureMode = (mode) => mode === "capture-v1" || mode === "typed-v1";
export const specialBallOptions = Object.freeze([
  [7, "netBall", "捕网球"], [9, "nestBall", "巢穴球"], [11, "repeatBall", "重复球"], [12, "timerBall", "计时球"],
].map(Object.freeze));
