import './style.css';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  DEFAULT_TAIL_KEY_IDS,
  isJinMaiMaiBreed,
  type KeyboardOrientation,
  type TailKeyMode,
} from './catEngine';
import { DEFAULT_BUILTIN_CATS, type CatSkinConfig } from './catSkins';
import type { KeyboardLayoutId } from './keyboardLayout';

interface AppSettings {
  x: number | null;
  y: number | null;
  scale: number;
  opacity?: number;
  alwaysOnTop: boolean;
  clickThroughLocked: boolean;
  showKeyBubbles: boolean;
  soundEnabled: boolean;
  autostart: boolean;
  catBreed: string;
  mcpEnabled: boolean;
  mcpPort: number;
  keyboardLayout: KeyboardLayoutId;
  keyboardOrientation: KeyboardOrientation;
  privacyPasswordGuard: boolean;
  tailKeyMode: TailKeyMode;
  tailKeyIds: string[];
  obsEnabled: boolean;
  obsPort: number;
  obsHidePet: boolean;
  skippedUpdateVersion?: string | null;
}

interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  assetName: string | null;
  downloadUrl: string | null;
  assetSha256: string | null;
  assetSize: number | null;
  installKind: string;
  notesSummary: string;
}

const TAIL_MODE_LABELS: Record<TailKeyMode, string> = {
  smart: '智能第三只手',
  custom: '自定义按键',
  edge: '近尾边缘区',
  off: '仅摆动',
};

const DEFAULT_UPDATE_HINT = '有新版本会在这里提示';

let settings: AppSettings = {
  x: null,
  y: null,
  scale: 1,
  alwaysOnTop: true,
  clickThroughLocked: false,
  showKeyBubbles: true,
  soundEnabled: true,
  autostart: false,
  catBreed: 'jinmaimai',
  mcpEnabled: true,
  mcpPort: 27420,
  keyboardLayout: '65',
  keyboardOrientation: 'cat',
  privacyPasswordGuard: true,
  tailKeyMode: 'smart',
  tailKeyIds: [...DEFAULT_TAIL_KEY_IDS],
  obsEnabled: false,
  obsPort: 27421,
  obsHidePet: false,
};

let catList: CatSkinConfig[] = [...DEFAULT_BUILTIN_CATS];
let sliderDragging = false;
let opacitySliderDragging = false;
let currentAppVersion = '1.0.1';

type MenuTabId = 'companion' | 'keyboard' | 'system';

let activeTab: MenuTabId = 'companion';

const menuEl = document.getElementById('context-menu') as HTMLDivElement;
const tabBodyEl = document.getElementById('menu-tab-body') as HTMLDivElement | null;
const breedPillsEl = document.getElementById('breed-pills') as HTMLDivElement | null;
const scaleSliderEl = document.getElementById('scale-slider') as HTMLInputElement;
const scaleValueEl = document.getElementById('scale-value') as HTMLButtonElement;
const opacitySliderEl = document.getElementById('opacity-slider') as HTMLInputElement | null;
const opacityValueEl = document.getElementById('opacity-value') as HTMLButtonElement | null;
const tailModeBadgeEl = document.getElementById('tail-mode-badge') as HTMLSpanElement;
const tailKeysCountEl = document.getElementById('tail-keys-count') as HTMLSpanElement;
const btnObsHideEl = document.getElementById('btn-obs-hide') as HTMLDivElement | null;

function closeMenu(): void {
  void invoke('close_context_menu');
}

/** 三页签切换：陪伴 / 键盘与直播 / 系统，切页后回到顶部。 */
function switchTab(nextTab: MenuTabId): void {
  activeTab = nextTab;
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    const isActive = btn.dataset.tab === activeTab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  document.querySelectorAll<HTMLElement>('[data-tab-panel]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.tabPanel !== activeTab);
  });
  if (tabBodyEl) {
    tabBodyEl.scrollTop = 0;
  }
}

function updateScaleSliderVisual(scaleVal: number): void {
  const pctNum = Math.round(Math.max(20, Math.min(100, scaleVal * 100)));
  if (scaleSliderEl) {
    scaleSliderEl.value = String(pctNum);
    const fillPct = ((pctNum - 20) / (100 - 20)) * 100;
    scaleSliderEl.style.setProperty('--p', `${fillPct.toFixed(1)}%`);
  }
  if (scaleValueEl) {
    scaleValueEl.textContent = `${pctNum}%`;
  }
}

function updateOpacitySliderVisual(value: number | undefined): void {
  const frac =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(1, Math.max(0.2, value))
      : 1;
  const pctNum = Math.round(frac * 100);
  if (opacitySliderEl) {
    opacitySliderEl.value = String(pctNum);
    const fillPct = ((pctNum - 20) / (100 - 20)) * 100;
    opacitySliderEl.style.setProperty('--p', `${fillPct.toFixed(1)}%`);
  }
  if (opacityValueEl) {
    opacityValueEl.textContent = `${pctNum}%`;
  }
}

/** 拨杆开关：`.sw.on` 即点亮。 */
function setSwitch(id: string, on: boolean): void {
  const el = document.getElementById(id);
  if (el) el.classList.toggle('on', on);
}

function currentBadgeSrc(): string {
  const avatar = document.querySelector<HTMLImageElement>('.idcard .avatar');
  return avatar ? avatar.src : '';
}

/** 角色卡：内置金麦麦用头像，MCP 捏出来的自定义猫用 emoji 占位；末尾一张虚线卡指向 MCP。 */
function renderRoles(): void {
  if (!breedPillsEl) return;
  const badge = currentBadgeSrc();
  breedPillsEl.innerHTML = '';
  for (const cat of catList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'role';
    if (cat.id === settings.catBreed) {
      btn.classList.add('active');
    }
    btn.dataset.breed = cat.id;

    if (cat.id === 'jinmaimai' && badge) {
      const img = document.createElement('img');
      img.src = badge;
      img.alt = '';
      btn.appendChild(img);
    } else {
      const chip = document.createElement('span');
      chip.className = 'role-emoji';
      chip.textContent = cat.emoji || '🐾';
      btn.appendChild(chip);
    }

    const name = document.createElement('b');
    name.textContent = cat.name;
    btn.appendChild(name);

    const tag = document.createElement('span');
    tag.textContent = cat.builtin ? '内置角色' : 'MCP 自定义';
    btn.appendChild(tag);

    breedPillsEl.appendChild(btn);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'role add';
  addBtn.dataset.action = 'copy-mcp';
  const plus = document.createElement('span');
  plus.className = 'plus';
  plus.textContent = '＋';
  const addLabel = document.createElement('span');
  addLabel.textContent = '用 MCP 捏一只';
  addBtn.appendChild(plus);
  addBtn.appendChild(addLabel);
  breedPillsEl.appendChild(addBtn);
}

/** 金麦麦没有拍键的尾巴：把它的设置项整组隐藏（其它品种照常显示）。 */
function syncTailRowVisibility(): void {
  const hide = isJinMaiMaiBreed(settings.catBreed);
  document.querySelectorAll<HTMLElement>('[data-tail-row]').forEach((el) => {
    el.classList.toggle('hidden', hide);
  });
}

function obsCopyHintText(): string {
  return settings.obsEnabled ? `:${settings.obsPort || 27421}` : '复制';
}

function syncUI(): void {
  setSwitch('sw-privacy', settings.privacyPasswordGuard !== false);
  setSwitch('sw-bubbles', settings.showKeyBubbles);
  setSwitch('sw-lock', settings.clickThroughLocked);
  setSwitch('sw-sound', settings.soundEnabled);
  setSwitch('sw-top', settings.alwaysOnTop);
  setSwitch('sw-autostart', settings.autostart);
  setSwitch('sw-mcp', settings.mcpEnabled);
  setSwitch('sw-obs', Boolean(settings.obsEnabled));
  setSwitch('sw-obs-hide', Boolean(settings.obsEnabled && settings.obsHidePet));

  if (btnObsHideEl) {
    btnObsHideEl.classList.toggle('hidden', !settings.obsEnabled);
  }

  const obsHint = document.getElementById('obs-copy-hint');
  if (obsHint && !obsHint.classList.contains('copied')) {
    obsHint.textContent = obsCopyHintText();
  }
  const obsUrlEl = document.getElementById('obs-url');
  if (obsUrlEl) {
    obsUrlEl.textContent = `http://127.0.0.1:${settings.obsPort || 27421}`;
  }

  if (!sliderDragging) {
    updateScaleSliderVisual(settings.scale);
  }
  if (!opacitySliderDragging) {
    updateOpacitySliderVisual(settings.opacity);
  }

  const kbLayout: KeyboardLayoutId = settings.keyboardLayout === '108' ? '108' : '65';
  const kbOrient: KeyboardOrientation = settings.keyboardOrientation === 'viewer' ? 'viewer' : 'cat';
  document.querySelectorAll<HTMLButtonElement>('[data-kblayout]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.kblayout === kbLayout);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-kborient]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.kborient === kbOrient);
  });

  const tailMode: TailKeyMode =
    settings.tailKeyMode === 'custom' ||
    settings.tailKeyMode === 'edge' ||
    settings.tailKeyMode === 'off'
      ? settings.tailKeyMode
      : 'smart';
  const tailIds = Array.isArray(settings.tailKeyIds) ? settings.tailKeyIds : [...DEFAULT_TAIL_KEY_IDS];
  document.querySelectorAll<HTMLButtonElement>('[data-tailmode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tailmode === tailMode);
  });
  if (tailModeBadgeEl) {
    tailModeBadgeEl.textContent = TAIL_MODE_LABELS[tailMode];
  }
  if (tailKeysCountEl) {
    tailKeysCountEl.textContent = `${tailIds.length} 键`;
  }
  syncTailRowVisibility();
  renderRoles();

  const noteEl = document.getElementById('role-note');
  if (noteEl) {
    const activeCat = catList.find((c) => c.id === settings.catBreed);
    noteEl.textContent = activeCat ? `${activeCat.name} 正在桌面上陪你。` : '';
  }

  const footVer = document.getElementById('foot-ver');
  if (footVer) footVer.textContent = `JinMaiMai v${currentAppVersion}`;
  const aboutVer = document.getElementById('about-ver');
  if (aboutVer) aboutVer.textContent = `v${currentAppVersion}`;
  const updateHint = document.getElementById('update-hint');
  if (updateHint && !updateHint.classList.contains('copied')) {
    updateHint.textContent = DEFAULT_UPDATE_HINT;
  }
}

async function applySettingsPatch(patch: Partial<AppSettings>): Promise<void> {
  settings = { ...settings, ...patch };
  syncUI();
  settings = await invoke<AppSettings>('update_settings', { patch: settings });
  syncUI();
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  document.body.removeChild(ta);
}

async function copyMcpConfig(): Promise<void> {
  const hint = document.getElementById('mcp-copy-hint');
  try {
    const jsonText = await invoke<string>('get_mcp_config');
    await copyText(jsonText);
    if (hint) {
      hint.textContent = '已复制';
      hint.classList.add('copied');
      setTimeout(() => {
        hint.textContent = '复制';
        hint.classList.remove('copied');
      }, 1800);
    }
  } catch (err) {
    console.error('Failed to copy MCP config:', err);
  }
}

async function copyObsUrl(): Promise<void> {
  const hint = document.getElementById('obs-copy-hint');
  try {
    if (!settings.obsEnabled) {
      await applySettingsPatch({ obsEnabled: true });
    }
    const url = await invoke<string>('get_obs_url');
    await copyText(url);
    if (hint) {
      hint.textContent = '已复制';
      hint.classList.add('copied');
      setTimeout(() => {
        hint.classList.remove('copied');
        hint.textContent = obsCopyHintText();
      }, 2000);
    }
  } catch (err) {
    console.error('Failed to copy OBS url:', err);
  }
}

async function createDesktopShortcut(): Promise<void> {
  const hint = document.getElementById('shortcut-hint');
  try {
    await invoke<string>('create_desktop_shortcut');
    if (hint) {
      hint.textContent = '已创建';
      hint.classList.add('copied');
      setTimeout(() => {
        hint.textContent = '创建';
        hint.classList.remove('copied');
      }, 1800);
    }
  } catch (err) {
    console.error('Failed to create shortcut:', err);
    if (hint) {
      hint.textContent = '失败';
      setTimeout(() => {
        hint.textContent = '创建';
      }, 1800);
    }
  }
}

async function triggerManualUpdateCheck(): Promise<void> {
  const hint = document.getElementById('update-hint');
  if (hint) {
    hint.textContent = '检查中…';
    hint.title = '';
  }
  try {
    const info = await invoke<UpdateInfo>('check_for_update');
    if (info.hasUpdate) {
      if (hint) {
        hint.textContent = `发现 v${info.latestVersion}，看主窗口气泡`;
        hint.classList.add('copied');
      }
      // 交给主窗口的「立即更新」气泡接管下载/校验/安装，菜单不再直接弹浏览器。
      void invoke('show_update_available', { info });
      setTimeout(() => {
        if (hint) {
          hint.textContent = DEFAULT_UPDATE_HINT;
          hint.classList.remove('copied');
        }
      }, 2600);
    } else if (hint) {
      hint.textContent = `已经是最新 v${info.currentVersion}`;
      setTimeout(() => {
        hint.textContent = DEFAULT_UPDATE_HINT;
        hint.classList.remove('copied');
      }, 2200);
    }
  } catch (err) {
    const msg = typeof err === 'string' ? err : String(err);
    if (hint) {
      // 菜单行太窄，放简短结论；完整原因挂在 title 上，鼠标停一下能看到。
      hint.textContent = msg.includes('限流') ? '接口限流，稍后再试' : '检查失败，点「检查」重试';
      hint.title = msg;
      setTimeout(() => {
        hint.textContent = DEFAULT_UPDATE_HINT;
        hint.title = '';
      }, 2600);
    }
  }
}

async function bootstrap(): Promise<void> {
  try {
    const [loadedSettings, loadedCats, ver] = await Promise.all([
      invoke<AppSettings>('get_settings'),
      invoke<CatSkinConfig[]>('get_cats'),
      invoke<string>('get_app_version'),
    ]);
    settings = loadedSettings;
    if (Array.isArray(loadedCats) && loadedCats.length > 0) {
      catList = loadedCats;
    }
    if (ver) {
      currentAppVersion = ver;
    }
  } catch (err) {
    console.error('Failed to load menu state:', err);
  }
  syncUI();

  const isWin7 = await invoke<boolean>('is_win7_ulw_mode').catch(() => false);
  if (isWin7) {
    document.documentElement.classList.add('win7-ulw-mode');
  }

  document.getElementById('btn-close-menu')?.addEventListener('click', () => closeMenu());

  document.querySelectorAll<HTMLButtonElement>('.tab').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const tab = btn.dataset.tab;
      if (tab === 'companion' || tab === 'keyboard' || tab === 'system') switchTab(tab);
    });
  });
  switchTab(activeTab);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMenu();
  });

  if (scaleSliderEl) {
    scaleSliderEl.addEventListener('pointerdown', () => {
      sliderDragging = true;
    });
    scaleSliderEl.addEventListener('input', () => {
      sliderDragging = true;
      const nextScale = Math.max(0.2, Math.min(1.0, Number(scaleSliderEl.value) / 100));
      updateScaleSliderVisual(nextScale);
      void invoke('preview_scale', { scale: nextScale });
    });
    const commitSliderScale = () => {
      sliderDragging = false;
      const nextScale = Math.max(0.2, Math.min(1.0, Number(scaleSliderEl.value) / 100));
      void applySettingsPatch({ scale: nextScale });
    };
    scaleSliderEl.addEventListener('change', commitSliderScale);
    scaleSliderEl.addEventListener('pointerup', () => {
      sliderDragging = false;
    });
  }

  if (scaleValueEl) {
    scaleValueEl.addEventListener('click', (e) => {
      e.stopPropagation();
      sliderDragging = false;
      updateScaleSliderVisual(1.0);
      void applySettingsPatch({ scale: 1.0 });
    });
  }

  if (opacitySliderEl) {
    opacitySliderEl.addEventListener('pointerdown', () => {
      opacitySliderDragging = true;
    });
    opacitySliderEl.addEventListener('input', () => {
      opacitySliderDragging = true;
      const nextOpacity = Math.max(0.2, Math.min(1.0, Number(opacitySliderEl.value) / 100));
      updateOpacitySliderVisual(nextOpacity);
      void invoke('preview_opacity', { opacity: nextOpacity });
    });
    const commitOpacity = () => {
      opacitySliderDragging = false;
      const nextOpacity = Math.max(0.2, Math.min(1.0, Number(opacitySliderEl.value) / 100));
      void applySettingsPatch({ opacity: nextOpacity });
    };
    opacitySliderEl.addEventListener('change', commitOpacity);
    opacitySliderEl.addEventListener('pointerup', () => {
      opacitySliderDragging = false;
    });
  }

  if (opacityValueEl) {
    opacityValueEl.addEventListener('click', (e) => {
      e.stopPropagation();
      opacitySliderDragging = false;
      updateOpacitySliderVisual(1.0);
      void applySettingsPatch({ opacity: 1.0 });
    });
  }

  menuEl.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>(
      '[data-action], [data-breed], [data-kblayout], [data-kborient], [data-tailmode]',
    );
    if (!target) return;

    const kbLayoutAttr = target.dataset.kblayout;
    if (kbLayoutAttr === '65' || kbLayoutAttr === '108') {
      void applySettingsPatch({ keyboardLayout: kbLayoutAttr });
      return;
    }

    const kbOrientAttr = target.dataset.kborient;
    if (kbOrientAttr === 'cat' || kbOrientAttr === 'viewer') {
      void applySettingsPatch({ keyboardOrientation: kbOrientAttr });
      return;
    }

    const tailModeAttr = target.dataset.tailmode;
    if (
      !isJinMaiMaiBreed(settings.catBreed) &&
      (tailModeAttr === 'smart' ||
        tailModeAttr === 'custom' ||
        tailModeAttr === 'edge' ||
        tailModeAttr === 'off')
    ) {
      void applySettingsPatch({ tailKeyMode: tailModeAttr });
      return;
    }

    const breedAttr = target.dataset.breed;
    if (breedAttr) {
      // 先换品种、再按返回的设置刷 UI，尾巴那组设置项才会立刻跟着藏/显
      void applySettingsPatch({ catBreed: breedAttr }).then(() => closeMenu());
      return;
    }

    switch (target.dataset.action) {
      case 'toggle-privacy':
        void applySettingsPatch({ privacyPasswordGuard: !(settings.privacyPasswordGuard !== false) });
        break;
      case 'toggle-bubbles':
        void applySettingsPatch({ showKeyBubbles: !settings.showKeyBubbles });
        break;
      case 'toggle-lock':
        void applySettingsPatch({ clickThroughLocked: !settings.clickThroughLocked });
        closeMenu();
        break;
      case 'toggle-sound':
        void applySettingsPatch({ soundEnabled: !settings.soundEnabled });
        break;
      case 'toggle-top':
        void applySettingsPatch({ alwaysOnTop: !settings.alwaysOnTop });
        break;
      case 'toggle-autostart':
        void applySettingsPatch({ autostart: !settings.autostart });
        break;
      case 'toggle-obs': {
        const nextObs = !settings.obsEnabled;
        void applySettingsPatch({
          obsEnabled: nextObs,
          obsHidePet: nextObs ? settings.obsHidePet : false,
        });
        break;
      }
      case 'copy-obs':
        void copyObsUrl();
        break;
      case 'toggle-obs-hide':
        void applySettingsPatch({ obsHidePet: !settings.obsHidePet });
        if (!settings.obsHidePet) {
          closeMenu();
        }
        break;
      case 'toggle-mcp':
        void applySettingsPatch({ mcpEnabled: !settings.mcpEnabled });
        break;
      case 'copy-mcp':
        void copyMcpConfig();
        break;
      case 'open-tail-picker':
        void invoke('open_tail_picker_from_menu');
        break;
      case 'desktop-shortcut':
        void createDesktopShortcut();
        break;
      case 'reset-pos':
        void invoke('reset_position');
        closeMenu();
        break;
      case 'check-update':
        void triggerManualUpdateCheck();
        break;
      case 'quit':
        void invoke('quit_app');
        break;
    }
  });

  await listen<AppSettings>('kuro-settings', (ev) => {
    settings = ev.payload;
    syncUI();
  });

  await listen<CatSkinConfig[]>('jinmaimai-cats', (ev) => {
    if (Array.isArray(ev.payload) && ev.payload.length > 0) {
      catList = ev.payload;
      syncUI();
    }
  });

  await listen('kuro-menu-opened', async () => {
    try {
      const [latestSettings, latestCats] = await Promise.all([
        invoke<AppSettings>('get_settings'),
        invoke<CatSkinConfig[]>('get_cats'),
      ]);
      settings = latestSettings;
      if (Array.isArray(latestCats) && latestCats.length > 0) {
        catList = latestCats;
      }
      syncUI();
      menuEl.scrollTop = 0;
    } catch {}
  });
}

void bootstrap();
