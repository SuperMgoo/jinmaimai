/**
 * 金麦麦渲染器与 catEngine 共用的布局快照。
 * 从旧的大肥鱼渲染器里抽出，金麦麦不再依赖任何大肥鱼素材。
 */
export interface JinMaiMaiLayout {
  logicalW: number;
  kbCenterX: number;
  kbCenterY: number;
  kbWidth: number;
  kbHeight: number;
  kbTiltRad: number;
  mouseBtnX: number;
  mouseBtnY: number;
  /** 真实鼠标在画布里的位置；触屏或指针尚未就位时为 null（不跟随，只跟随按键） */
  cursor: { x: number; y: number } | null;
  mouseX: number;
  mouseY: number;
  catFacing: boolean;
  mouseNX: number;
  mouseLeft: boolean;
  mouseRight: boolean;
  mouseActiveAt: number;
  mouseClickAt: number;
  petEnergy: number;
  privacyMode: boolean;
  privacyTypingAt: number;
  is108: boolean;
  /** 起床气：0..1 的怒气值（catEngine 的 crossAmount 平滑值）。金麦麦渲染器靠它画皱眉、眯眼和头顶怒气符号 */
  cross?: number;
}
