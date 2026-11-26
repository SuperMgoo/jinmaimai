import bodyUrl from './assets/jinmaimai/body.png';
import eyeLUrl from './assets/jinmaimai/eye_l.png';
import eyeRUrl from './assets/jinmaimai/eye_r.png';
import type { JinMaiMaiLayout } from './jinmaimaiLayout';

interface HandState {
  x: number;
  y: number;
  tx: number;
  ty: number;
  lastAt: number;
  /** 挤压量：>0 压扁（下压段），<0 拉长（回弹那一下的过冲） */
  squash: number;
  /** 弹簧速度，和 squash 联动（见 stepSquash） */
  squashVel: number;
  /** 下压段至少持续到这个时刻，保证打字再快也能看出"落键" */
  pressUntil: number;
  heldVks: Set<number>;
}

interface BodyGeom {
  charCenterX: number;
  charBaseY: number;
  drawW: number;
  drawH: number;
  pivotOff: number;
  pivotY: number;
  spritePointToWorld: (nx: number, ny: number) => { x: number; y: number };
}

const BODY_YELLOW = '#FCC51E';   // = body.png 实测黄 (252,197,30)，胳膊根部靠它和身体连成一片
const FACE_CREAM = '#FDF1DB';    // = body.png 脸部奶油色 (253,241,219)，手掌用它
const LINE_BROWN = '#94501B';    // = body.png 实测描边 (148,80,27)：往里 2–6 像素取中位数，别量最外圈那层抗锯齿
                                 //   （旧值 #9B643D 是量到了边缘的混色像素，画出来比身体轮廓淡一大截，接口处像换了一根线）
const LINE_W = 3.6;              // 描边粗细，和身体轮廓一致（新图轮廓约 3.6 世界像素）
const ARM_R_ROOT = 12.5;         // 肩根半径（世界坐标）：跟着缩小后的身体一起减
const ARM_R_WRIST = 7;           // 手腕半径
const HAND_R_TYPING = 13.5;      // 打字时手掌圆半径
const HAND_R_MOUSE = 11;         // 抓鼠标时手掌圆半径
// 捂眼睛的手掌：比打字时大一圈，才能把眼睛整个盖住（不然只剩两个小圆片浮在眼窝里）
const HAND_R_PRIVACY = 16.5;
const BODY_SCALE = 0.895;        // 键鼠尺寸不动，身体在这个比例上再缩一点（286 → 256）
// 互动：多久没动静开始犯困 / 睡着
const DOZE_AFTER_MS = 45_000;
const SLEEP_AFTER_MS = 90_000;
const WAKE_FLASH_MS = 720;

// ---- 打字手感：下压 / 回弹两段（v7）----
// 以前只有"按下瞬间压扁、随后指数衰减"，没有回弹，看着像手陷下去不弹起来。
//   下压段 PRESS_MS：按下就快速压到 1（临界阻尼，不过冲），哪怕点得再快也走完这一段；
//   回弹段：手指离开后换成欠阻尼弹簧往回弹，冲过 0 变成"抽条"，弹一下就收住。
const PRESS_MS = 55;            // 下压段最短时长：点得再快也有个落键动作
const PRESS_HZ = 11;            // 下压弹簧固有频率：越大落键越"硬"（≈45ms 压到 95%）
const PRESS_DAMPING = 1.0;      // 下压用临界阻尼：只压下去，不过冲
const PRESS_IMPULSE = 16;       // 按下瞬间给弹簧的初速度，起手更脆
const REBOUND_HZ = 6.2;         // 回弹弹簧固有频率（松开后约 40ms 归零，60ms 拉到最长）
const REBOUND_DAMPING = 0.38;   // 欠阻尼 → 回弹过冲约 25%（负值 = 拉长），弹一下就收住
const SQUASH_MAX = 1;
const SQUASH_MIN = -0.55;       // 回弹过冲的视觉上限，再大就像橡皮了
// 刚被吵醒的 720ms 里 body 正在 wakeShake，手心压/弹的幅度先压到 55%，
// 等抖完再恢复，两个动作就不会叠在一起抖成一团。
const WAKE_PRESS_SOFTEN = 0.55;

// ---- v8 试验：肩部接点的保守补弧 ----
// 口子成因：edgeCrossing() 用「按行查表」的轮廓估交点，和 body.png 实际的渐变轮廓差 1~2px，
// 描边起笔和外沿断口之间就留一个小口（用户暂时接受的那 1~2px）。
// 修法：从描边起笔处沿描边方向往回补一小段「渐细的楔形」，前端满线宽、尾端收到 0.4px，
// 压在断口上把两边接起来。只动这一小段，胳膊的填充/描边/几何一律不动。
// 和 v6.5 的写法一致。
const SHOULDER_PATCH = false;
const SHOULDER_PATCH_LEN = 3.2;   // 楔形往回多长（世界像素）
const SHOULDER_PATCH_TIP = 0.4;    // 尾端半宽（渐细，避免在黄面上戳出一个平头）

type FidgetKind = 'lookL' | 'lookR' | 'tiltL' | 'tiltR' | 'stretch' | 'blink2';

interface ZzzParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  born: number;
  life: number;
  size: number;
}

interface SparkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  born: number;
  life: number;
  size: number;
}

/**
 * 金麦麦（JinMaiMai）桌宠渲染器。
 * 同色填充会把压到的那段身体轮廓刷掉，所以描边压管子内侧、侧边线起点落在轮廓断口上（edgeCrossing）；
 * 手是同样配色的圆圈，下压/回弹由一段阻尼弹簧驱动（见 stepSquash）。
 */
export class JinMaiMaiRenderer {
  private body: HTMLImageElement;
  private eyeL: HTMLImageElement;
  private eyeR: HTMLImageElement;
  /** body.png 每行左右轮廓（精灵坐标），用来判断胳膊的侧边线从哪里起笔 */
  private silhouette: Array<[number, number]> | null = null;
  /** body.png 每行左右两条棕色描边的中线 x（精灵坐标，-1 = 该行没有）。
   *  胳膊侧边线的起笔点钉在这条中线和管壁的交点上，接缝就不会留口子。
   */
  private brownL: number[] | null = null;
  private brownR: number[] | null = null;

  private nextBlinkAt = performance.now() + 3200 + Math.random() * 2600;
  private blinkUntil = 0;
  private lastKeyAt = -10000;
  /** 最近一次敲的键（世界坐标），眼睛据此往下看 */
  private lastKeyPt = { x: 0, y: 0 };
  private petEnergy = 0;

  private readonly SPR_W = 448;
  private readonly SPR_H = 556;
  private readonly EYE_L = { cx: 175.1, cy: 191.2 };
  private readonly EYE_R = { cx: 288.5, cy: 191.1 };
  // 肩根：脸下沿(277)再往下一点，落在身体最宽那段上。
  private readonly SH_L = { x: 104, y: 296 };
  private readonly SH_R = { x: 344, y: 296 };

  private eyeGazeX = 0;
  private eyeGazeY = 0;
  /** 眼球横向/纵向最大偏移（精灵像素）：眼睛 45×50，±8.6/±7.2 刚好到边又不穿帮 */
  private readonly GAZE_MAX_X = 8.6;
  private readonly GAZE_MAX_Y = 7.2;
  /** 眼睛到目标多远时眼球基本顶到边（精灵像素） */
  private readonly GAZE_REACH = 74;
  /** 微抖相位：跟光标时加零点几像素的抖动，眼睛才不像贴纸 */
  private gazeTremorPhase = Math.random() * 1000;
  /** 这一帧的眼睛是不是在追真实光标（决定要不要加微抖） */
  private gazeTracking = false;
  /** 光标在边上时整只往那边倾的偏移（世界像素），加在 charCenterX 上 */
  private gazeLean = 0;

  // ---- 起床气：0..1 怒气值，来自布局里的 cross（catEngine 的 crossAmount） ----
  private grump = 0;
  private lastGrump = 0;
  /** 这一轮生气的起点，用来做起手包络（先猛地皱眉，再慢慢松） */
  private grumpAt = -10000;
  /** 头顶"啪"一下的怒气符号（💢 那四根筋）的相位 */
  private angerMarkPhase = Math.random() * 1000;
  /** 生气时整只小幅发抖的横向偏移（世界像素） */
  private grumpShakeX = 0;

  // ---- 互动状态：打盹 / 睡着 / 小动作 ----
  /** 最后一次有动静的时刻（敲键、动鼠标、被摸） */
  private lastTouchAt = performance.now();
  /** 0..1：困了（眼皮半闭、身子往下沉、点头） */
  private drowsy = 0;
  /** 0..1：睡着了（闭眼、Zzz、呼吸变慢） */
  private deepSleep = 0;
  /** 被吵醒的那一下，抖一抖 */
  private wakeAt = -10000;
  private fidgetKind: FidgetKind | null = null;
  private fidgetStart = 0;
  private fidgetDur = 0;
  private nextFidgetAt = performance.now() + 5200;
  private fidgetShift = 0;
  private fidgetTilt = 0;
  private fidgetLook = 0;
  private fidgetLift = 0;
  private blink2Until = 0;
  private nextZAt = 0;
  private zzz: ZzzParticle[] = [];
  private sparks: SparkParticle[] = [];
  private lastPetEnergy = 0;

  private bodyShiftX = 0;
  private bodyShiftTarget = 0;
  private bodyTilt = 0;
  private bodyTiltTarget = 0;
  private bodyBob = 0;
  private bodyBreath = 0;

  private leftHand: HandState = {
    x: 100, y: 290, tx: 100, ty: 290, lastAt: -10000,
    squash: 0, squashVel: 0, pressUntil: -10000, heldVks: new Set(),
  };
  private rightHand: HandState = {
    x: 348, y: 290, tx: 348, ty: 290, lastAt: -10000,
    squash: 0, squashVel: 0, pressUntil: -10000, heldVks: new Set(),
  };
  /** 手心压/弹的视觉幅度（0..1）：刚被吵醒的那一下会被压小，见 WAKE_PRESS_SOFTEN */
  private pressGain = 1;

  constructor() {
    const mk = (src: string) => {
      const img = new Image();
      img.src = src;
      return img;
    };
    this.body = mk(bodyUrl);
    this.eyeL = mk(eyeLUrl);
    this.eyeR = mk(eyeRUrl);
  }

  public onPrivacyModeChanged(active: boolean): void {
    if (active) {
      this.leftHand.heldVks.clear();
      this.rightHand.heldVks.clear();
    }
  }

  public onPrivacyTyping(): void {
    this.bodyBob = Math.min(0.6, this.bodyBob + 0.4);
  }

  public resetLeftHandForMouse(): void {
    this.leftHand.lastAt = -10000;
  }

  public onMouseAction(_now: number = performance.now()): void {}

  public getHandBusyState(now: number): { leftHeld: number; rightHeld: number; rightBusy: boolean } {
    const leftHeld = this.leftHand.heldVks.size;
    const rightHeld = this.rightHand.heldVks.size;
    const rightBusy = rightHeld > 0 || now - this.rightHand.lastAt < 135;
    return { leftHeld, rightHeld, rightBusy };
  }

  public triggerTailPreview(pt: { x: number; y: number }, layout: JinMaiMaiLayout): void {
    if (layout.privacyMode) return;
    const now = performance.now();
    this.rightHand.tx = pt.x;
    this.rightHand.ty = pt.y;
    this.rightHand.lastAt = now;
    // 预览也按一次落键走：压到底再回弹，别直接把手压扁在那儿
    this.rightHand.squashVel = 0;
    this.rightHand.pressUntil = now + PRESS_MS;
    this.bodyBob = Math.min(1, this.bodyBob + 0.5);
  }

  public onKeyDown(
    vk: number,
    pt: { x: number; y: number },
    layout: JinMaiMaiLayout,
    repeat: boolean,
    _useTail: boolean,
  ): void {
    if (layout.privacyMode || repeat) return;
    const now = performance.now();
    this.lastKeyAt = now;
    this.lastKeyPt = { x: pt.x, y: pt.y };
    this.bodyBob = Math.min(1, this.bodyBob + 0.65);

    const normX = Math.max(-1, Math.min(1, (pt.x - layout.kbCenterX) / (layout.kbWidth * 0.46)));
    const isLeftSide = pt.x < layout.kbCenterX - 2;
    this.bodyTiltTarget = normX * 0.07;
    this.bodyShiftTarget = normX * 9;

    const target = isLeftSide ? this.leftHand : this.rightHand;
    const dx = isLeftSide ? -3 : 3;
    target.tx = pt.x + dx;
    target.ty = Math.min(layout.kbCenterY + 4, pt.y - 8);
    target.lastAt = now;
    this.strike(target, now);
    target.heldVks.add(vk);
  }

  /** 落键：给弹簧一个初速度，并开启下压段（真正压到 1 由 update() 里的弹簧完成） */
  private strike(hand: HandState, now: number): void {
    hand.squashVel = Math.max(hand.squashVel, PRESS_IMPULSE);
    hand.pressUntil = now + PRESS_MS;
  }

  public onKeyUp(vk: number): void {
    this.leftHand.heldVks.delete(vk);
    this.rightHand.heldVks.delete(vk);
  }

  public update(dt: number, now: number, layout: JinMaiMaiLayout): void {
    this.petEnergy += ((layout.petEnergy || 0) - this.petEnergy) * (1 - Math.exp(-3 * dt));

    // ---- 起床气：被硬叫醒时 catEngine 会把 cross 拉起来，这里只负责表情 ----
    const crossTarget = Math.max(0, Math.min(1, layout.cross ?? 0));
    if (crossTarget > 0.5 && this.lastGrump <= 0.5) {
      // 刚开始生气：记时间点，后面眉毛和怒气符号靠它做包络
      this.grumpAt = now;
      this.angerMarkPhase = 0;
    }
    this.lastGrump = crossTarget;
    // 起火快（0.18 秒起来）、消气慢（约 1 秒松掉），才像"气还没消"
    const grumpK = 1 - Math.exp(-(crossTarget > this.grump ? 16 : 3.2) * dt);
    this.grump += (crossTarget - this.grump) * grumpK;
    if (this.grump < 0.003) this.grump = 0;
    // 气到发抖：只有横向一点点，幅度大了就像在抽搐
    this.grumpShakeX = this.grump > 0.12 ? Math.sin(now * 0.048) * 1.5 * this.grump : 0;

    // ---- 有没有动静：敲键 / 动鼠标 / 按鼠标 / 被摸 ----
    const busy =
      !layout.privacyMode &&
      (now - this.lastKeyAt < 900 ||
        now - layout.mouseActiveAt < 1200 ||
        layout.mouseLeft ||
        layout.mouseRight ||
        this.petEnergy > 0.12);
    if (busy) this.lastTouchAt = now;
    const idleMs = now - this.lastTouchAt;

    // 被摸起来：撒几颗金色小星星
    if (this.petEnergy > 0.45 && this.lastPetEnergy <= 0.45 && !layout.privacyMode) {
      const g0 = this.computeGeom(now, layout);
      const head = g0.spritePointToWorld(0.5, 0.16);
      this.sparkBurst(head.x, head.y, now);
    }
    this.lastPetEnergy = this.petEnergy;

    // ---- 犯困 / 睡着：45 秒没动静开始打盹，90 秒睡着 ----
    const wantDoze = !layout.privacyMode && idleMs > DOZE_AFTER_MS ? 1 : 0;
    const wantSleep = !layout.privacyMode && idleMs > SLEEP_AFTER_MS ? 1 : 0;
    const dozeK = 1 - Math.exp(-(wantDoze ? 0.75 : 9) * dt);
    const sleepK = 1 - Math.exp(-(wantSleep ? 0.42 : 6.5) * dt);
    this.drowsy += (wantDoze - this.drowsy) * dozeK;
    this.deepSleep += (wantSleep - this.deepSleep) * sleepK;
    if (this.drowsy < 0.002 && !wantDoze) this.drowsy = 0;
    if (this.deepSleep < 0.002 && !wantSleep) this.deepSleep = 0;

    // 睡着被吵醒：抖一下、眼睛一下子睁开
    if (busy && (this.drowsy > 0.25 || this.deepSleep > 0.12)) {
      this.wakeAt = now;
      this.drowsy = Math.max(0, this.drowsy - 0.55);
      this.deepSleep = 0;
      this.zzz.length = 0;
      this.nextZAt = 0;
    }
    const wakeElapsed = now - this.wakeAt;
    const wakeShake =
      wakeElapsed >= 0 && wakeElapsed < WAKE_FLASH_MS
        ? Math.sin(wakeElapsed * 0.045) * 2.6 * (1 - wakeElapsed / WAKE_FLASH_MS)
        : 0;

    // ---- 小动作：东张西望 / 歪头 / 伸懒腰 / 连眨两下 ----
    const sleepy = this.drowsy > 0.28 || this.deepSleep > 0.1;
    if (this.fidgetKind && now > this.fidgetStart + this.fidgetDur) {
      this.fidgetKind = null;
    }
    if (
      !this.fidgetKind &&
      !sleepy &&
      !layout.privacyMode &&
      now >= this.nextFidgetAt &&
      idleMs > 2600 &&
      this.petEnergy < 0.2
    ) {
      const kinds: FidgetKind[] = ['lookL', 'lookR', 'tiltL', 'tiltR', 'stretch', 'blink2'];
      const kind = kinds[Math.floor(Math.random() * kinds.length)];
      const durMap: Record<FidgetKind, number> = {
        lookL: 1700,
        lookR: 1700,
        tiltL: 1500,
        tiltR: 1500,
        stretch: 1400,
        blink2: 480,
      };
      this.fidgetKind = kind;
      this.fidgetStart = now;
      this.fidgetDur = durMap[kind];
      this.nextFidgetAt = now + 4200 + Math.random() * 5200;
    }
    if (this.fidgetKind === 'blink2') {
      this.blinkUntil = Math.max(this.blinkUntil, now + 150);
    }
    const fu = this.fidgetKind
      ? Math.max(0, Math.min(1, (now - this.fidgetStart) / this.fidgetDur))
      : 0;
    const env = this.fidgetKind ? Math.sin(Math.PI * fu) : 0;
    const kind = this.fidgetKind;
    this.fidgetShift = kind === 'lookL' ? -7 * env : kind === 'lookR' ? 7 * env : 0;
    this.fidgetTilt =
      kind === 'tiltL' ? -0.055 * env : kind === 'tiltR' ? 0.055 * env : 0;
    this.fidgetLook =
      kind === 'lookL' ? -0.9 * env : kind === 'lookR' ? 0.9 * env : 0;
    this.fidgetLift = kind === 'stretch' ? 26 * env : 0;

    // 呼吸：睡着时更慢更深
const breathFreq = 0.0034 - 0.0016 * this.deepSleep;
    const breathAmp = 2.0 + 1.6 * this.deepSleep + 0.8 * this.drowsy;
    this.bodyBreath = Math.sin(now * breathFreq) * breathAmp;
    this.bodyBob *= Math.exp(-4.5 * dt);

    // 打字造成的侧倾会慢慢回正（原来一直歪着）
    if (now - this.lastKeyAt > 900) {
      this.bodyShiftTarget *= Math.exp(-1.6 * dt);
      this.bodyTiltTarget *= Math.exp(-1.6 * dt);
    }

    const k = 1 - Math.exp(-7 * dt);
    this.bodyShiftX += (this.bodyShiftTarget + this.fidgetShift - this.bodyShiftX) * k;
    this.bodyTilt += (this.bodyTiltTarget + this.fidgetTilt - this.bodyTilt) * k;

    // 眼皮：醒着全开，困了/睡着直接闭（不要半闭那种渐变，看着脏）
    if (now > this.nextBlinkAt && !sleepy) {
      this.blinkUntil = now + 120;
      this.nextBlinkAt = now + 2600 + Math.random() * 3600;
    }

    const g = this.computeGeom(now, layout);
    const shL = g.spritePointToWorld(this.SH_L.x / this.SPR_W, this.SH_L.y / this.SPR_H);
    const shR = g.spritePointToWorld(this.SH_R.x / this.SPR_W, this.SH_R.y / this.SPR_H);
    const mouseMode =
      !layout.privacyMode &&
      (layout.mouseLeft || layout.mouseRight || now - layout.mouseActiveAt < 900);
    const isHappy = !layout.privacyMode && this.petEnergy > 0.25;

    // 眼睛看向正在做的事：敲键看键、抓鼠标看鼠标、其余跟着真实光标走。
    // layout.cursor 是宠物局部坐标，鼠标在窗口外时会是负数/超界——那正是「全屏跟随」要的信息；
    // 旧写法用 mouseNX（整个屏幕的归一化比例）当眼睛目标：猫在屏幕右边时光标明明贴在脸左边，眼睛也往右看，
    // 而且 lookY 恒等于 eyeMid.y，眼睛永远不会往上看。
    const eyeMid = g.spritePointToWorld(this.EYE_L.cx / this.SPR_W, this.EYE_L.cy / this.SPR_H);
    const cursorPt = layout.cursor;
    let lookX = eyeMid.x;
    let lookY = eyeMid.y;
    let tracking = false;
    if (now - this.lastKeyAt < 650) {
      lookX = this.lastKeyPt.x;
      lookY = this.lastKeyPt.y;
    } else if (cursorPt) {
      lookX = cursorPt.x;
      lookY = cursorPt.y;
      tracking = true;
    } else if (mouseMode) {
      lookX = layout.mouseX;
      lookY = layout.mouseY;
    } else if (this.fidgetLook !== 0) {
      lookX = eyeMid.x + this.fidgetLook * 160;
    }
    const toSprite = this.SPR_W / g.drawW;   // 世界像素 -> 精灵像素
    // tanh 软饱和：近处跟得准，远了自然停在眼角，不会像 clamp 那样一直死贴边
    const gx = Math.tanh(((lookX - eyeMid.x) * toSprite) / this.GAZE_REACH);
    const gy = Math.tanh(((lookY - eyeMid.y) * toSprite) / this.GAZE_REACH);
    // 睡着时眼睛是闭的，视线自己往上飘一点，像在做梦
    const dreamGaze = this.deepSleep * Math.sin(now * 0.0009) * 3;
    const targetGazeX = gx * this.GAZE_MAX_X + dreamGaze;
    const targetGazeY = gy * this.GAZE_MAX_Y;
    // 扫视：要使的劲大就「唰」地看过去，小幅微调慢慢挪（眼球才有生物感，不是摇杆）
    const saccade =
      Math.abs(targetGazeX - this.eyeGazeX) + Math.abs(targetGazeY - this.eyeGazeY) > 1.6;
    const gazeK = 1 - Math.exp(-(saccade ? 26 : 8) * dt);
    this.eyeGazeX += (targetGazeX - this.eyeGazeX) * gazeK;
    this.eyeGazeY += (targetGazeY - this.eyeGazeY) * gazeK;
    this.gazeTracking = tracking;
    this.gazeTremorPhase += dt;
    // 光标在很边上时，整只往那边倾一点点（眼球到顶了身体还能再给一点方向感）
    this.gazeLean += (gx * 3.4 - this.gazeLean) * (1 - Math.exp(-5 * dt));

    let lTargetX: number, lTargetY: number, rTargetX: number, rTargetY: number;
    // 待机时手垂在身体两侧，指尖刚好搭在键盘后沿（跟着键盘位置走，别写死）
    const restHandY = layout.kbCenterY - layout.kbHeight * 0.5 - 12;
    if (layout.privacyMode) {
      // 捂眼睛：两只手掌抬到眼睛上（v7 起胳膊管子照画，见 renderForeground）
      const eyeL = g.spritePointToWorld(this.EYE_L.cx / this.SPR_W, this.EYE_L.cy / this.SPR_H);
      const eyeR = g.spritePointToWorld(this.EYE_R.cx / this.SPR_W, this.EYE_R.cy / this.SPR_H);
      lTargetX = eyeL.x; lTargetY = eyeL.y + 2;
      rTargetX = eyeR.x; rTargetY = eyeR.y + 2;
    } else if (isHappy) {
      lTargetX = shL.x - 26; lTargetY = shL.y - 12;
      rTargetX = shR.x + 26; rTargetY = shR.y - 12;
    } else if (this.fidgetLift > 1) {
      // 伸懒腰：两只手一起抬到肩侧
      lTargetX = shL.x - 34; lTargetY = shL.y - 6 - this.fidgetLift;
      rTargetX = shR.x + 34; rTargetY = shR.y - 6 - this.fidgetLift;
    } else {
      if (mouseMode) {
        // 抓鼠标后半部分：手掌搭在鼠标靠身体的一侧，前面按键露出来
        lTargetX = layout.mouseX;
        lTargetY = layout.mouseY + (layout.catFacing ? -7 : 7);
      } else if (now - this.leftHand.lastAt < 420 || this.leftHand.heldVks.size > 0) {
        lTargetX = this.leftHand.tx; lTargetY = this.leftHand.ty;
      } else {
        lTargetX = shL.x - 26; lTargetY = restHandY;
      }
      if (now - this.rightHand.lastAt < 420 || this.rightHand.heldVks.size > 0) {
        rTargetX = this.rightHand.tx; rTargetY = this.rightHand.ty;
      } else {
        rTargetX = shR.x + 26; rTargetY = restHandY;
      }
    }
    // 睡着时手也往下松一点
    const sleepRelax = this.deepSleep * 5;
    lTargetY += sleepRelax;
    rTargetY += sleepRelax;

    const hl = 1 - Math.exp(-22 * dt);
    this.leftHand.x += (lTargetX - this.leftHand.x) * hl;
    this.leftHand.y += (lTargetY - this.leftHand.y) * hl;
    this.rightHand.x += (rTargetX - this.rightHand.x) * hl;
    this.rightHand.y += (rTargetY - this.rightHand.y) * hl;

    // ---- 打字手感：下压 / 回弹两段（v7）----
    // 下压段（还按着，或者 PRESS_MS 还没走完）：硬弹簧压到 1，临界阻尼不过冲；
    // 回弹段（手指已经抬起、下压段也过了）：软弹簧往 0 弹，过冲成负值就是那一下"弹起来"。
    // 刚被吵醒时把视觉幅度压小（pressGain），别和 body 的 wakeShake 叠在一起抖。
    const waking = wakeElapsed >= 0 && wakeElapsed < WAKE_FLASH_MS;
    this.pressGain = waking
      ? WAKE_PRESS_SOFTEN + (1 - WAKE_PRESS_SOFTEN) * (wakeElapsed / WAKE_FLASH_MS)
      : 1;
    for (const hand of [this.leftHand, this.rightHand]) {
      const pressing = now < hand.pressUntil || hand.heldVks.size > 0;
      if (pressing) this.stepSquash(hand, 1, PRESS_HZ, PRESS_DAMPING, dt);
      else this.stepSquash(hand, 0, REBOUND_HZ, REBOUND_DAMPING, dt);
    }

    // 被吵醒抖一下，抖动量借 bodyBob 用一帧
    if (wakeShake !== 0) {
      this.bodyShiftX += wakeShake;
    }

    // ---- Zzz 冒泡 + 小星星 ----
    if (this.deepSleep > 0.62 && now >= this.nextZAt) {
      this.nextZAt = now + 1500;
      const head = g.spritePointToWorld(0.72, 0.2);
      this.zzz.push({
        x: head.x,
        y: head.y,
        vx: 6 + Math.random() * 5,
        vy: -13 - Math.random() * 5,
        born: now,
        life: 2600,
        size: 11 + Math.random() * 4,
      });
    }
    this.zzz = this.zzz.filter((p) => now - p.born < p.life);
    for (const p of this.zzz) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
    this.sparks = this.sparks.filter((p) => now - p.born < p.life);
    for (const p of this.sparks) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 26 * dt;
    }
  }

  private sparkBurst(x: number, y: number, now: number): void {
    for (let i = 0; i < 5; i++) {
      this.sparks.push({
        x: x + (Math.random() - 0.5) * 44,
        y: y + (Math.random() - 0.5) * 20,
        vx: (Math.random() - 0.5) * 26,
        vy: -16 - Math.random() * 22,
        born: now,
        life: 900 + Math.random() * 400,
        size: 2.6 + Math.random() * 2.4,
      });
    }
  }

  private computeGeom(now: number, layout: JinMaiMaiLayout): BodyGeom {
    // 65 键时整体右移 30：不然待机时左手正好压在玩具鼠标上
    const charX = layout.is108 ? 268 : 222;
    const baseCharY = layout.is108 ? 366 : 364;
    const breath = this.bodyBreath + this.bodyBob * 3.4;
    // 犯困/睡着：整只往下沉一点，还带一点“点头”的起伏
    const nod =
      (this.drowsy * 1.8 + this.deepSleep * 3.0) * (0.5 + 0.5 * Math.sin(now * 0.0016));
    const sleepSink = this.drowsy * 2.6 + this.deepSleep * 5.4 + nod;
    const charCenterX = charX + this.bodyShiftX + this.gazeLean + this.grumpShakeX;
    const charBaseY = baseCharY + breath + sleepSink;
    // 键盘鼠标尺寸不动，身体比键盘窄一点（原来 286/300，缩到 256/270）
    const drawW = (layout.is108 ? 300 : 286) * BODY_SCALE;
    const drawH = drawW * (this.SPR_H / this.SPR_W);
    const pivotOff = 48;
    const pivotY = charBaseY - pivotOff;

    const spritePointToWorld = (nx: number, ny: number) => {
      const lx = (nx - 0.5) * drawW;
      const ly = ny * drawH - drawH + pivotOff;
      const c = Math.cos(this.bodyTilt);
      const s = Math.sin(this.bodyTilt);
      return {
        x: charCenterX + lx * c - ly * s,
        y: pivotY + lx * s + ly * c,
      };
    };

    return { charCenterX, charBaseY, drawW, drawH, pivotOff, pivotY, spritePointToWorld };
  }

  /** 读一次 body.png 的每行左右轮廓，之后用来拼胳膊的 clip 多边形（只读一次） */
  private ensureSilhouette(): void {
    if (this.silhouette) return;
    const img = this.body;
    if (!img.complete || img.naturalWidth <= 0) return;
    const cv = document.createElement('canvas');
    cv.width = this.SPR_W;
    cv.height = this.SPR_H;
    const c = cv.getContext('2d', { willReadFrequently: true });
    if (!c) return;
    c.drawImage(img, 0, 0, this.SPR_W, this.SPR_H);
    let data: Uint8ClampedArray;
    try {
      data = c.getImageData(0, 0, this.SPR_W, this.SPR_H).data;
    } catch {
      return;
    }
    const rows: Array<[number, number]> = [];
    const bandL: number[] = [];
    const bandR: number[] = [];
    const isBrown = (x: number, y: number): boolean => {
      const o = (y * this.SPR_W + x) * 4;
      if (data[o + 3] < 120) return false;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      // body.png 里那圈描边约 (150,82,30)；往外是黄 (255,210,52)，往里也可能是黄
      return r > 120 && r < 215 && g < 140 && b < 95 && r - g > 42;
    };
    for (let y = 0; y < this.SPR_H; y++) {
      let l = -1;
      let r = -1;
      for (let x = 0; x < this.SPR_W; x++) {
        if (data[(y * this.SPR_W + x) * 4 + 3] > 120) {
          if (l < 0) l = x;
          r = x;
        }
      }
      rows.push([l, r]);
      // 左右描边带的中线：从轮廓往里找第一段连续棕色，取首尾中点。
      let bl = -1;
      let br = -1;
      if (l >= 0) {
        let x = l;
        while (x < Math.min(r, l + 16) && !isBrown(x, y)) x++;
        if (x < Math.min(r, l + 16)) {
          let first = x;
          while (x < Math.min(r, l + 16) && isBrown(x, y)) x++;
          bl = (first + x - 1) / 2;
        }
        x = r;
        while (x > Math.max(l, r - 16) && !isBrown(x, y)) x--;
        if (x > Math.max(l, r - 16)) {
          let last = x;
          while (x > Math.max(l, r - 16) && isBrown(x, y)) x--;
          br = (last + x + 1) / 2;
        }
      }
      bandL.push(bl);
      bandR.push(br);
    }
    this.silhouette = rows;
    this.brownL = bandL;
    this.brownR = bandR;
  }

  /** 世界坐标点是否落在身体轮廓内（用来把胳膊侧边线的起点落在轮廓上） */
  private insideBody(pt: { x: number; y: number }, g: BodyGeom, pad = 0): boolean {
    const rows = this.silhouette;
    if (!rows) return false;
    const bx = 1 + this.bodyBob * 0.018;
    const by = 1 - this.bodyBob * 0.014;
    const vx = pt.x - g.charCenterX;
    const vy = pt.y - g.pivotY;
    const c = Math.cos(-this.bodyTilt);
    const sn = Math.sin(-this.bodyTilt);
    // 反变换：先退旋转，再退 renderBody() 里那下 bob 挤压
    const lx = (vx * c - vy * sn) / bx;
    const ly = (vx * sn + vy * c) / by;
    const nx = lx / g.drawW + 0.5;
    const ny = (ly + g.drawH - g.pivotOff) / g.drawH;
    const row = Math.round(ny * this.SPR_H);
    if (row < 0 || row >= this.SPR_H) return false;
    const e = rows[row];
    if (!e || e[0] < 0) return false;
    const sx = nx * this.SPR_W;
    return sx > e[0] + pad && sx < e[1] - pad;
  }

  /** 精灵像素 -> 世界坐标（和 computeGeom().spritePointToWorld 同一套变换，含 bob 和 tilt）*/
  private spriteToWorld(g: BodyGeom, sx0: number, sy0: number): [number, number] {
    const nx = sx0 / this.SPR_W;
    const ny = sy0 / this.SPR_H;
    const lx = (nx - 0.5) * g.drawW;
    const ly = ny * g.drawH - g.drawH + g.pivotOff;
    const bx = 1 + this.bodyBob * 0.018;
    const by = 1 - this.bodyBob * 0.014;
    const X = bx * lx;
    const Y = by * ly;
    const c = Math.cos(this.bodyTilt);
    const sn = Math.sin(this.bodyTilt);
    return [g.charCenterX + X * c - Y * sn, g.pivotY + X * sn + Y * c];
  }

  /**
   * 身体轮廓描边带"指向身体内部"的单位向量（世界坐标）。
   * 精灵空间里左轮廓的里侧是 +x、右轮廓是 -x，bodyTilt 只转角度不改左右。
   */
  private bodyBandInward(g: BodyGeom, side: 'left' | 'right'): [number, number] {
    const s = side === 'left' ? 1 : -1;
    const c = Math.cos(this.bodyTilt);
    const sn = Math.sin(this.bodyTilt);
    return [c * s, sn * s];
  }

  /** 身体轮廓描边带的中线，转成世界坐标折线（每 2 精灵行一个点）。*/
  private bodyBandWorld(g: BodyGeom, side: 'left' | 'right'): Array<[number, number]> {
    const arr = side === 'left' ? this.brownL : this.brownR;
    if (!arr) return [];
    const out: Array<[number, number]> = [];
    for (let row = 0; row < this.SPR_H; row += 2) {
      const bx = arr[row];
      if (!(bx >= 0)) continue;
      out.push(this.spriteToWorld(g, bx, row));
    }
    return out;
  }

  /**
   * 管壁折线第一次和"身体轮廓描边中线"相交的位置（从根部往外走）。
   * 这个交点就是胳膊和身体的永久连接点：管壁穿出轮廓的那一点正好落在描边中线上，
   * 侧边线从这里起笔，线的外沿刚好接住身体轮廓，不会像以前那样差半个线宽留个口子。
   */
  private wallBandCrossing(
    pts: Array<[number, number]>,
    bands: Array<Array<[number, number]>>,
  ): { index: number; t: number; x: number; y: number; band: number; seg: number } | null {
    for (let i = 0; i + 1 < pts.length; i++) {
      const ax = pts[i][0];
      const ay = pts[i][1];
      const dx = pts[i + 1][0] - ax;
      const dy = pts[i + 1][1] - ay;
      for (let bi = 0; bi < bands.length; bi++) {
        const band = bands[bi];
        for (let k = 0; k + 1 < band.length; k++) {
          const cx = band[k][0];
          const cy = band[k][1];
          const ex = band[k + 1][0] - cx;
          const ey = band[k + 1][1] - cy;
          // 采样有断行时两点会隔很远，这种段不参与求交，免得连出假交点。
          if (Math.hypot(ex, ey) > 16) continue;
          const den = dx * ey - dy * ex;
          if (Math.abs(den) < 1e-6) continue;
          const t = ((cx - ax) * ey - (cy - ay) * ex) / den;
          const u = ((cx - ax) * dy - (cy - ay) * dx) / den;
          if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
            return { index: i, t, x: ax + dx * t, y: ay + dy * t, band: bi, seg: k };
          }
        }
      }
    }
    return null;
  }

  public renderBody(ctx: CanvasRenderingContext2D, now: number, layout: JinMaiMaiLayout): void {
    const g = this.computeGeom(now, layout);
    const img = this.body;
    if (!img.complete || img.naturalWidth <= 0) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, layout.logicalW, layout.kbCenterY - layout.kbHeight * 0.36);
    ctx.clip();
    ctx.translate(g.charCenterX, g.pivotY);
    ctx.rotate(this.bodyTilt);
    ctx.scale(1 + this.bodyBob * 0.018, 1 - this.bodyBob * 0.014);
    ctx.drawImage(img, -g.drawW * 0.5, -g.drawH + g.pivotOff, g.drawW, g.drawH);

    ctx.save();
    ctx.translate(-g.drawW * 0.5, -g.drawH + g.pivotOff);
    ctx.scale(g.drawW / this.SPR_W, g.drawH / this.SPR_H);
    this.drawEyes(ctx, now, layout);
    ctx.restore();
    ctx.restore();
  }

  private drawEyes(ctx: CanvasRenderingContext2D, now: number, layout: JinMaiMaiLayout): void {
    const blinking = now < this.blinkUntil;
    const privacy = layout.privacyMode;
    // 生气时不眯成开心眼：正在气头上，被摸也别笑
    const happy = !privacy && this.grump < 0.35 && this.petEnergy > 0.25;
    // 困了 / 睡着：直接闭眼，不做半闭的压扁过渡
const sleepyClosed = !privacy && (this.drowsy > 0.32 || this.deepSleep > 0.1);
    const grump = this.grump;

    const eyes = [
      { ...this.EYE_L, img: this.eyeL, mirror: false },
      { ...this.EYE_R, img: this.eyeR, mirror: true },
    ];

    // 起床气：两道往里压的眉毛。画在眼睛之前，这样闭眼/眯眼时眉毛也还在（生气闭眼更像"忍着"）
    if (grump > 0.03) {
      const a = Math.min(1, grump * 1.15);
      const drop = 7.5 * a;    // 内端往下压
      const lift = 8.5 * a;    // 外端往上挑
      const baseY = eyes[0].cy - 42;
      for (const e of eyes) {
        const inner = e.mirror ? -1 : 1;   // 朝向脸中心的方向
        // 怒眉画成"外端细、内端粗"的楔形填充（等粗的一根线太秀气，皱眉压不住脸）
        const x0 = e.cx - inner * 23, y0 = baseY - lift;
        const x2 = e.cx + inner * 22, y2 = baseY + drop;
        const cx = e.cx + inner * 2, cy = baseY - (lift - drop) * 0.34;
        const N = 10;
        const top: Array<[number, number]> = [];
        const bot: Array<[number, number]> = [];
        for (let i = 0; i <= N; i++) {
          const t = i / N;
          const u = 1 - t;
          const px = u * u * x0 + 2 * u * t * cx + t * t * x2;
          const py = u * u * y0 + 2 * u * t * cy + t * t * y2;
          const dx = 2 * u * (cx - x0) + 2 * t * (x2 - cx);
          const dy = 2 * u * (cy - y0) + 2 * t * (y2 - cy);
          const len = Math.hypot(dx, dy) || 1;
          const nx = -dy / len, ny = dx / len;
          const h = 1.8 + 4.3 * t;   // 外端 ~3.6px 粗，内端 ~12px 粗
          top.push([px + nx * h, py + ny * h]);
          bot.push([px - nx * h, py - ny * h]);
        }
        ctx.save();
        ctx.fillStyle = LINE_BROWN;
        ctx.beginPath();
        ctx.moveTo(top[0][0], top[0][1]);
        for (let i = 1; i <= N; i++) ctx.lineTo(top[i][0], top[i][1]);
        for (let i = N; i >= 0; i--) ctx.lineTo(bot[i][0], bot[i][1]);
        ctx.closePath();
        ctx.fill();
        // 内端补个圆头，免得楔形收口太尖
        ctx.beginPath();
        ctx.arc(x2, y2, 5.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    // 闭眼（眨眼 / 防偷窥 / 打盹 / 睡着）：一条弧线
    const drawClosed = (upward: boolean) => {
      for (const e of eyes) {
        ctx.save();
        ctx.strokeStyle = LINE_BROWN;
        ctx.lineWidth = 5.5;
        ctx.lineCap = 'round';
        ctx.beginPath();
        if (upward) {
          ctx.moveTo(e.cx - 21, e.cy + 6);
          ctx.quadraticCurveTo(e.cx, e.cy - 15, e.cx + 21, e.cy + 6);
        } else {
          ctx.moveTo(e.cx - 21, e.cy - 1);
          ctx.quadraticCurveTo(e.cx, e.cy + 14, e.cx + 21, e.cy - 1);
        }
        ctx.stroke();
        ctx.restore();
      }
    };

    if (privacy || blinking) {
      drawClosed(false);
      return;
    }

    if (happy) {
      drawClosed(true);
      return;
    }

    if (sleepyClosed) {
      drawClosed(false);
      return;
    }

    for (const e of eyes) {
      ctx.save();
      // 跟光标时眼球上有一点点高频微抖，盯着看才不僵
      const tremor = this.gazeTracking ? Math.sin(this.gazeTremorPhase * 13) * 0.22 : 0;
      ctx.translate(e.cx + this.eyeGazeX + tremor, e.cy + this.eyeGazeY);
      // 生气时把眼白压扁一点 = 眯眼瞪着
      if (grump > 0.02) ctx.scale(1, 1 - 0.24 * grump);
      if (e.mirror) ctx.scale(-1, 1);
      const w = e.img.width;
      const h = e.img.height;
      if (e.img.complete && e.img.naturalWidth > 0) {
        ctx.drawImage(e.img, -w / 2, -h / 2, w, h);
      }
      ctx.restore();
    }
  }

  public renderForeground(
    ctx: CanvasRenderingContext2D,
    _dt: number,
    now: number,
    layout: JinMaiMaiLayout,
  ): void {
    this.ensureSilhouette();
    const g = this.computeGeom(now, layout);
    const shL = g.spritePointToWorld(this.SH_L.x / this.SPR_W, this.SH_L.y / this.SPR_H);
    const shR = g.spritePointToWorld(this.SH_R.x / this.SPR_W, this.SH_R.y / this.SPR_H);

    const mouseMode =
      !layout.privacyMode &&
      (layout.mouseLeft || layout.mouseRight || now - layout.mouseActiveAt < 900);


    // 捂眼睛（privacyMode）：手抬到眼前，胳膊管子照画；手掌同时放大一圈（HAND_R_PRIVACY），
    // 和 update() 里 privacyMode 的手位、04 第十二节一致。
    const typingR = layout.privacyMode ? HAND_R_PRIVACY : HAND_R_TYPING;
    this.drawArm(ctx, g, shL, this.leftHand, 'left', mouseMode ? HAND_R_MOUSE : typingR, mouseMode);
    this.drawArm(ctx, g, shR, this.rightHand, 'right', typingR, false);

    // 睡着冒出来的 Zzz
    if (this.zzz.length > 0) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const p of this.zzz) {
        const u = Math.max(0, Math.min(1, (now - p.born) / p.life));
        const alpha = Math.sin(Math.PI * Math.min(1, u * 1.35));
        ctx.save();
        ctx.globalAlpha = Math.max(0, alpha) * 0.9;
        ctx.translate(p.x, p.y);
        ctx.rotate(-0.18 + u * 0.3);
        ctx.font = `800 ${(p.size * (0.7 + u * 0.7)).toFixed(1)}px "Segoe UI", system-ui, sans-serif`;
        ctx.fillStyle = LINE_BROWN;
        ctx.fillText('Z', 0, 0);
        ctx.restore();
      }
      ctx.restore();
    }

    // 被摸出来的金色小星星
    if (this.sparks.length > 0) {      ctx.save();
      for (const p of this.sparks) {
        const u = Math.max(0, Math.min(1, (now - p.born) / p.life));
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - u) * 0.95;
        ctx.translate(p.x, p.y);
        ctx.rotate(u * 1.6);
        ctx.fillStyle = '#F9C736';
        const s = p.size * (0.5 + u * 0.8);
        ctx.beginPath();
        for (let i = 0; i < 4; i++) {
          const a = (i / 4) * Math.PI * 2;
          ctx.lineTo(Math.cos(a) * s * 2.1, Math.sin(a) * s * 2.1);
          ctx.lineTo(Math.cos(a + Math.PI / 4) * s * 0.8, Math.sin(a + Math.PI / 4) * s * 0.8);
        }
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      ctx.restore();
    }

    // 起床气：头顶「啪」一下的怒气符号 + 两股往上冒的白汽
    if (this.grump > 0.05) {
      const a = this.grump;
      const since = Math.max(0, now - this.grumpAt);
      const pop = Math.min(1, since / 220);          // 起手 0.22 秒弹出来
      const pulse = 0.88 + 0.12 * Math.sin(since * 0.012);
      const s = (7.0 + 4.5 * pop) * pulse;
      const mark = g.spritePointToWorld(0.795, 0.125);
      ctx.save();
      ctx.globalAlpha = Math.min(1, a * 1.3) * (0.5 + 0.5 * pop);
      ctx.translate(mark.x, mark.y);
      ctx.strokeStyle = '#E2562F';
      ctx.lineWidth = 3.2;
      ctx.lineCap = 'round';
      for (let i = 0; i < 4; i++) {
        ctx.save();
        ctx.rotate((i / 4) * Math.PI * 2 + Math.PI / 4);
        ctx.beginPath();
        ctx.moveTo(s * 0.42, 0);
        ctx.lineTo(s * 1.5, 0);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(s * 1.5, 0, 2.1, -Math.PI / 2, Math.PI / 2);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();

      // 白汽：两只耳朵位置各冒一股，用时间算相位，不占粒子数组
      ctx.save();
      for (const side of [-1, 1]) {
        const p = ((since / 900 + (side > 0 ? 0.5 : 0)) % 1 + 1) % 1;
        const src = g.spritePointToWorld(0.5 + side * 0.135, 0.115);
        ctx.globalAlpha = Math.max(0, (1 - p)) * 0.42 * a;
        ctx.fillStyle = '#FDF1DB';
        ctx.beginPath();
        ctx.arc(src.x + side * p * 5, src.y - p * 16, 2.6 + p * 3.4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  /**
   * 一条胳膊：从肩根长出来、经肘点弯到手腕的变宽度管子 + 一个圆圈手掌。
   * 管子画在身体**上面**（身前），**不做任何 clip**（v6.3 试过 clip 到身体之外 = 胳膊钻到身子后面，用户当场否掉，别回头）。
   * 同色填充会把压到的那段身体轮廓刷掉，所以：
   *
   *
   */
  private drawArm(
    ctx: CanvasRenderingContext2D,
    g: BodyGeom,
    shoulder: { x: number; y: number },
    hand: HandState,
    side: 'left' | 'right',
    handR: number,
    mouseGrip: boolean,
  ): void {
    // 管子从肩根起笔；埋在身体里那一截由下面的 ROOT_EXT 补（见 04 第十一节）
    const rootX = shoulder.x;
    const rootY = shoulder.y;
    const rdx = hand.x - rootX;
    const rdy = hand.y - rootY;
    const rdist = Math.max(1, Math.hypot(rdx, rdy));
    const rux = rdx / rdist;
    const ruy = rdy / rdist;

    // 管子收到掌心里面一点，末端交给手掌圆盖住（所以没有腕线）
    const stop = Math.max(rdist * 0.5, rdist - handR * 0.3);
    const wx = rootX + rux * stop;
    const wy = rootY + ruy * stop;

    // 肘点：向外鼓一点、略低，形成原形象那种软弯
const outward = side === 'left' ? -1 : 1;
    const bow = Math.min(16, rdist * 0.2);
    const ex = (rootX + wx) / 2 + outward * bow;
    const ey = (rootY + wy) / 2 + Math.min(9, rdist * 0.1);

    // 沿根部切线（root → 肘点）往身体里回退一截，只加一段藏在身体里的直管：
    // 外面看到的曲线一点不变，但管子起笔的横切面整块落进轮廓里，不会从轮廓里戳出一个角。
    // 反方向正好朝向身体——肩头鼓出一个黄包，横切面还在轮廓上戳出一条没描边的直切面。
    // 肩窝那个交点也就找不到了。肩根离轮廓只有约 9.7 像素（比管子半宽 14.3 还浅），
    // 所以改成朝身体里面回退，长度试到横切面两个角都在轮廓里为止。
    const ROOT_EXT = 22;
    const tdx = ex - rootX;
    const tdy = ey - rootY;
    const tdl = Math.max(0.001, Math.hypot(tdx, tdy));
    const n0x = -tdy / tdl;
    const n0y = tdx / tdl;
    const rExt = ARM_R_ROOT + LINE_W * 0.5;
    const inX = g.charCenterX - rootX;
    const inY = g.charBaseY - g.drawH * 0.42 - rootY;
    const inL = Math.max(0.001, Math.hypot(inX, inY));
    let extX = rootX - (tdx / tdl) * ROOT_EXT;
    let extY = rootY - (tdy / tdl) * ROOT_EXT;
    for (let len = ROOT_EXT; len <= ROOT_EXT * 2.6; len += 5) {
      const cx = rootX + (inX / inL) * len;
      const cy = rootY + (inY / inL) * len;
      if (
        this.insideBody({ x: cx + n0x * rExt, y: cy + n0y * rExt }, g) &&
        this.insideBody({ x: cx - n0x * rExt, y: cy - n0y * rExt }, g)
      ) {
        extX = cx;
        extY = cy;
        break;
      }
    }

    const N = 16;
    const leftPts: Array<[number, number]> = [[extX + n0x * rExt, extY + n0y * rExt]];
    const rightPts: Array<[number, number]> = [[extX - n0x * rExt, extY - n0y * rExt]];
    /** 每个采样点的单位法线（+n 指 leftPts 那一侧），描边往里让的时候要用 */
    const normals: Array<[number, number]> = [[n0x, n0y]];
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const omt = 1 - t;
      const px = omt * omt * rootX + 2 * omt * t * ex + t * t * wx;
      const py = omt * omt * rootY + 2 * omt * t * ey + t * t * wy;
      const tx = 2 * omt * (ex - rootX) + 2 * t * (wx - ex);
      const ty = 2 * omt * (ey - rootY) + 2 * t * (wy - ey);
      const tl = Math.max(0.001, Math.hypot(tx, ty));
      const nx = -ty / tl;
      const ny = tx / tl;
      // +LINE_W/2：描边是压在管子内侧画的（见下面 2)，可见半径 = 管子半径，
      // 所以管子要按"可见半径"再放大半个线宽，胳膊看上去的粗细才和以前一样。
      const r = ARM_R_ROOT + (ARM_R_WRIST - ARM_R_ROOT) * t + LINE_W * 0.5;
      leftPts.push([px + nx * r, py + ny * r]);
      rightPts.push([px - nx * r, py - ny * r]);
      normals.push([nx, ny]);
    }

    // 0) 捂眼睛（privacyMode）也照画管子：v6.4 那时这里判断 privacyMode 就跳过管子、只留手掌，
    //    结果密码框前台时只剩两个奶油圆浮在脸上（用户原话："输入密码时候，胳膊没了"）。
    //    现在臂和手一起画，手掌在 privacyMode 下加大到 HAND_R_PRIVACY，读作"双手捂眼"。
    // 1) 管子填色：胳膊画在身体**上面**（在身前）。
    //    所以下面两条侧边线必须从"轮廓被刷断的地方"精确起笔（见 edgeCrossing）。
    ctx.save();
    ctx.lineJoin = 'round';
    const tube = new Path2D();
    tube.moveTo(leftPts[0][0], leftPts[0][1]);
    for (const p of leftPts) tube.lineTo(p[0], p[1]);
    for (let i = rightPts.length - 1; i >= 0; i--) tube.lineTo(rightPts[i][0], rightPts[i][1]);
    tube.closePath();

    // 管子填色：和身体同色，出了身体才是胳膊
    ctx.fillStyle = BODY_YELLOW;
    ctx.fill(tube);

    // 2) 描边压在管子**内侧**：按法线往里让半个线宽再描，线的外沿正好落在管壁上。
    //    线的外沿又偏出去半格，4 倍放大下就是那道"台阶"。压在里侧之后，
    //    胳膊的可见轮廓 = 管子边界 = 身体轮廓被刷断的那条边，两边正好对上。
    ctx.strokeStyle = LINE_BROWN;
    ctx.lineWidth = LINE_W;
    // 平头：起点正好压在轮廓上，沿轮廓切一刀；换成圆头会在黄面上鼓出一个小半圆。
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    // 身体左右两条描边中线（世界坐标），用来把两条侧边线的起笔钉在轮廓交点。
    const bands = [this.bodyBandWorld(g, 'left'), this.bodyBandWorld(g, 'right')];
    const strokeInset = (pts: Array<[number, number]>, insetSign: number, probeSign: number) => {
      const px = (i: number) => pts[i][0] + normals[i][0] * insetSign * LINE_W * 0.5;
      const py = (i: number) => pts[i][1] + normals[i][1] * insetSign * LINE_W * 0.5;
      // 优先用"管壁 ∩ 描边中线"的精确交点当永久连接点；
      // 找不到交点（管壁整条埋在身体里 / 整条都在体外）才退回旧的探针 + 30% 兜底。
      const hit = this.wallBandCrossing(pts, bands);
      let index: number;
      let t: number;
      let roundStart = false;
      /** 永久连接点：身体轮廓上那个点，侧边线的起点必须落在它上面 */
      let anchor: { x: number; y: number } | null = hit ? { x: hit.x, y: hit.y } : null;
      if (hit) {
        index = hit.index;
        t = hit.t;
      } else {
        // 管壁离身体轮廓有多远（逐采样点），后面两条判断都要用。
        const dToBand = pts.map((p) => {
          let d = Infinity;
          for (const band of bands) {
            for (let k = 0; k < band.length; k++) {
              const dd = Math.hypot(band[k][0] - p[0], band[k][1] - p[1]);
              if (dd < d) d = dd;
            }
          }
          return d;
        });
        let bestI = 0;
        for (let i = 1; i < dToBand.length; i++) if (dToBand[i] < dToBand[bestI]) bestI = i;
        /**
         * A) 管壁一路贴着身体轮廓走（臂外侧在肩窝那一段就是）：这时候再去描一条侧边线，
         *    就会和身体轮廓并成"双线"。从"离开轮廓超过一个线宽"那一点才开始描 ——
         *    肩窝那儿只剩身体轮廓一条线，胳膊的线从它上面分叉出来，和原画一致（_ref_R_shoulder.png）。
         */
        const HUG = LINE_W * 0.95;
        if (bestI > 0 && dToBand[bestI] <= HUG) {
          let start = -1;
          for (let i = bestI; i < dToBand.length; i++) {
            if (dToBand[i] > HUG) {
              start = i;
              break;
            }
          }
          if (start > 0) {
            // 起笔退回一个采样点、用圆头收口：侧边线跟身体轮廓是并排的两条线，
            // 平头会在接头处留一个 1~2px 的横向台阶，圆头能把这一步抹成圆角。
            index = Math.max(0, start - 1);
            t = 0;
            roundStart = true;
            // 这条壁贴着轮廓走：肩窝那段交给身体轮廓自己，侧边线不从轮廓上接线，
            // 免得接头处留一小块凸起。
            anchor = null;
          } else {
            const e = this.edgeCrossing(pts, normals, probeSign, g);
            index = e.index;
            t = e.t;
          }
        } else {
          const e = this.edgeCrossing(pts, normals, probeSign, g);
          index = e.index;
          t = e.t;
          // 这条壁整条埋在被黄管刷掉的那块身体里（手打中间键时臂壁横在肚子上，两头都在体内），
          // 描边没有轮廓可以接。那就一路描到底，但起笔不能从"埋在肩膀里那段管子头"开始：
          // 那一段是从肩窝深处拐出来的，落在画面上是肩膀上一根横着的折线。
          // 从离肩根最近的那个采样点起笔（正好是肩根横切面），线头落在肩膀上，顺着胳膊往下走。
          if (dToBand[0] > HUG && index > 0) {
            let iRoot = 0;
            let bestD = Infinity;
            for (let i = 0; i < pts.length; i++) {
              const d = Math.hypot(pts[i][0] - rootX, pts[i][1] - rootY);
              if (d < bestD) {
                bestD = d;
                iRoot = i;
              }
            }
            index = iRoot;
            t = 0;
            roundStart = true;
          }
        }
      }
      const j = Math.min(index + 1, pts.length - 1);
      // 起点必须落在这条"往里让过"的线上：让之前那个点（管壁上的交点）和让之后差半个线宽，
      // 直接从管壁点起笔会多出一小段斜的，接缝那儿看着就是个豁口。
const sx = px(index) + (px(j) - px(index)) * t;
      const sy = py(index) + (py(j) - py(index)) * t;
      ctx.beginPath();
      if (anchor) {
        ctx.moveTo(anchor.x, anchor.y);
      } else {
        ctx.moveTo(sx, sy);
      }
      for (let i = index + 1; i < pts.length; i++) ctx.lineTo(px(i), py(i));
      ctx.lineCap = roundStart ? 'round' : 'butt';
      ctx.stroke();
      ctx.lineCap = 'butt';

      // v8 保守补弧：从起笔处沿描边方向往回补一个渐细的楔形，把"起笔点"和"轮廓断口"
      // 之间那 1~2px 的口子接上。宽度从满线宽收到 SHOULDER_PATCH_TIP，不会在黄面上戳平头。
      // 楔子四角用起笔点处的法线张开：两腰沿 ±法线、前后沿 ±描边方向。
      if (SHOULDER_PATCH && index > 0) {
        const nx = normals[index][0] * insetSign;
        const ny = normals[index][1] * insetSign;
        const halfW = LINE_W * 0.5;
        // 描边在起笔处的方向（指向管子远端）：取下一个顶点的方向向量
        const j2 = Math.min(index + 1, pts.length - 1);
        let dx = px(j2) - sx;
        let dy = py(j2) - sy;
        const dl = Math.hypot(dx, dy);
        if (dl > 0.01) {
          dx /= dl;
          dy /= dl;
          const bx = sx - dx * SHOULDER_PATCH_LEN;
          const by = sy - dy * SHOULDER_PATCH_LEN;
          ctx.beginPath();
          ctx.moveTo(sx + nx * halfW, sy + ny * halfW);
          ctx.lineTo(bx + nx * SHOULDER_PATCH_TIP, by + ny * SHOULDER_PATCH_TIP);
          ctx.lineTo(bx - nx * SHOULDER_PATCH_TIP, by - ny * SHOULDER_PATCH_TIP);
          ctx.lineTo(sx - nx * halfW, sy - ny * halfW);
          ctx.closePath();
          ctx.fillStyle = LINE_BROWN;
          ctx.fill();
        }
      }
    };
    // 左边界的外法线是 +n（描边往里让 = -n）；右边界反过来
    strokeInset(leftPts, -1, 1);
    strokeInset(rightPts, 1, -1);

    // 手打中间键（N/空格等）时管子斜横过身体侧轮廓：朝身体中线那侧壁整条埋在
    // silhouette 里，起笔点被推到手腕附近，黄色填充又把"腋下"那截身体轮廓刷断，
    // 沿身体原图侧边界把落在管多边形**外面**的点重描一遍（管内跳过——那里露出的是手臂）。
    // 只在管子包围盒附近动手，避免重描到无关轮廓。
    this.repairArmpitOutline(ctx, g, tube, leftPts, rightPts, side);
    ctx.restore();

    // 3) 手掌
    this.drawHand(ctx, hand, handR, mouseGrip);
  }

  /**
   * 阻尼弹簧积分（半隐式欧拉 + 固定小步长）：suqash 朝 target 收敛。
   * 掉帧时把本帧步长截到 1/30 再切小步，w·h 足够小，不会积分发散。
   */
  private stepSquash(
    hand: HandState,
    target: number,
    hz: number,
    damping: number,
    dt: number,
  ): void {
    const w = Math.PI * 2 * hz;
    const c = 2 * damping * w;
    const sub = 6;
    const h = Math.min(dt, 1 / 30) / sub;
    for (let i = 0; i < sub; i++) {
      const acc = w * w * (target - hand.squash) - c * hand.squashVel;
      hand.squashVel += acc * h;
      hand.squash += hand.squashVel * h;
    }
    if (hand.squash > SQUASH_MAX) {
      hand.squash = SQUASH_MAX;
      hand.squashVel = Math.min(0, hand.squashVel);
    } else if (hand.squash < SQUASH_MIN) {
      hand.squash = SQUASH_MIN;
      hand.squashVel = Math.max(0, hand.squashVel);
    }
    // 收尾：残差小到看不出来就归零，别一直微微颤
    if (Math.abs(hand.squash) < 0.004 && Math.abs(hand.squashVel) < 0.05) {
      hand.squash = 0;
      hand.squashVel = 0;
    }
  }

  /** 手掌：一个圆圈，填脸部的奶油色、描棕；下压时压扁，回弹时抽条 */
  private drawHand(
    ctx: CanvasRenderingContext2D,
    hand: HandState,
    handR: number,
    mouseGrip: boolean,
  ): void {
    const sq = Math.max(SQUASH_MIN, Math.min(SQUASH_MAX, hand.squash * this.pressGain));
    // 下压：横着胖、竖着矮；回弹（sq<0）：竖着抽条、横着收 —— 回弹那一下的系数比下压大一点，
    // 不然过冲只有 1~2 像素，1 倍缩放下根本看不出来"弹"。
    const sxK = sq >= 0 ? 0.09 : 0.22;
    const syK = sq >= 0 ? 0.13 : 0.32;
    const sx = (1 + sq * sxK) * (mouseGrip ? 1.12 : 1);
    const sy = (1 - sq * syK) * (mouseGrip ? 0.9 : 1);
    // 压下去手跟着沉一点、弹回来抬一点，看着才像"按"在键上（幅度很小，别把腕子拉开缝）
    const dip = sq * 2.2;
    ctx.save();
    ctx.translate(hand.x, hand.y + dip);
    ctx.scale(sx, sy);
    ctx.beginPath();
    ctx.arc(0, 0, Math.max(2, handR - LINE_W * 0.5), 0, Math.PI * 2);
    ctx.fillStyle = FACE_CREAM;
    ctx.fill();
    ctx.strokeStyle = LINE_BROWN;
    ctx.lineWidth = LINE_W;
    ctx.stroke();
    ctx.restore();
  }

  /**
   * 补"腋下"断口：手打中间键（N/空格）时黄管斜横身体侧轮廓，朝中线那侧壁整条
   * 埋在 silhouette 内、起笔点被推到手腕旁，管子闭合多边形又刷掉了一截身体侧轮廓。
   * 按 body.png 原始侧边界逐点复查：点在管多边形外（且邻近被管覆盖的区间）就重描，
   * 管内跳过（那里露出的本来就该是手臂）。只动管子包围盒附近，不碰别处。
   */
  private repairArmpitOutline(
    ctx: CanvasRenderingContext2D,
    g: BodyGeom,
    tube: Path2D,
    leftPts: Array<[number, number]>,
    rightPts: Array<[number, number]>,
    side: 'left' | 'right',
  ): void {
    const rows = this.silhouette;
    if (!rows) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of [...leftPts, ...rightPts]) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
    const PAD = LINE_W * 2;
    minX -= PAD; maxX += PAD; minY -= PAD; maxY += PAD;

    // sprite 边界点 -> 世界：和 renderBody 里那套变换一致（旋转方向别写反，
    // 之前这里写成 +sn/-sn，和身体对不上，tilt 一偏就整体偏 2~4px）。
    const toWorld = (sx0: number, sy0: number): [number, number] =>
      this.spriteToWorld(g, sx0, sy0);

    type WP = { x: number; y: number; covered: boolean };
    const seq: WP[] = [];
    for (let row = 0; row < this.SPR_H; row += 2) {
      const e = rows[row];
      if (!e || e[0] < 0) continue;
      const sx0 = side === 'left' ? e[0] : e[1];
      const [wx, wy] = toWorld(sx0, row);
      if (wx < minX || wx > maxX || wy < minY || wy > maxY) continue;
      seq.push({ x: wx, y: wy, covered: ctx.isPointInPath(tube, wx, wy) });
    }
    // 只保留"邻近被管子覆盖区域"的管外点：前后 10 行内存在 covered 点。
    const NEAR = 5;
    const picked: WP[] = [];
    for (let i = 0; i < seq.length; i++) {
      if (seq[i].covered) continue;
      let near = false;
      for (let k = Math.max(0, i - NEAR); k < Math.min(seq.length, i + NEAR + 1); k++) {
        if (seq[k].covered) { near = true; break; }
      }
      if (near) picked.push(seq[i]);
    }
    // 按相邻间距 > 7px 切成连续段。
    const groups: WP[][] = [];
    for (const p of picked) {
      const g0 = groups[groups.length - 1];
      const last = g0?.[g0.length - 1];
      if (last && Math.hypot(p.x - last.x, p.y - last.y) <= 7) g0.push(p);
      else groups.push([p]);
    }
    ctx.save();
    ctx.strokeStyle = LINE_BROWN;
    ctx.lineWidth = LINE_W;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const grp of groups) {
      if (grp.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(grp[0].x, grp[0].y);
      for (const p of grp) ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * 侧边线的起笔点：描边外沿和身体轮廓的交点（二分到亚像素）。
   * 起点落在这里，胳膊那条棕色线正好接住身体轮廓被填色刷断的那个断口。
   * 返回的是"第 index 段上的参数 t"，调用方拿它去插值自己那条（往里让过的）线。
   */
  private edgeCrossing(
    pts: Array<[number, number]>,
    normals: Array<[number, number]>,
    probeSign: number,
    g: BodyGeom,
  ): { index: number; t: number } {
    const half = LINE_W * 0.5;
    const probe = (i: number) => ({
      x: pts[i][0] + normals[i][0] * probeSign * half,
      y: pts[i][1] + normals[i][1] * probeSign * half,
    });
    const inside = (p: { x: number; y: number }) => this.insideBody(p, g, 0);

    for (let i = 0; i < pts.length; i++) {
      const pb = probe(i);
      if (!inside(pb)) {
        // 根部一开始就在轮廓外（手在身体外侧伸出去）：没有可以接的轮廓，从第一个点画
        if (i === 0) return { index: 0, t: 0 };
        const pa = probe(i - 1);
        let a = pa;
        let b2 = pb;
        for (let k = 0; k < 8; k++) {
          const m = { x: (a.x + b2.x) / 2, y: (a.y + b2.y) / 2 };
          if (inside(m)) a = m;
          else b2 = m;
        }
        const seg = Math.max(0.001, Math.hypot(pb.x - pa.x, pb.y - pa.y));
        return { index: i - 1, t: Math.hypot(a.x - pa.x, a.y - pa.y) / seg };
      }
    }
    // 整条管子都在身体里（很少见）：从 30% 处起描，根部照样不封口
const i = Math.max(0, Math.round((pts.length - 1) * 0.3));
    return { index: i, t: 0 };
  }
}
