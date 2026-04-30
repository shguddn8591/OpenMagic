const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

// ── Win32 FFI (Windows only) ────────────────────────────────────────────────
let keybd_event, VkKeyScanA;
if (process.platform === 'win32') {
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    keybd_event = user32.func('void __stdcall keybd_event(uint8_t bVk, uint8_t bScan, uint32_t dwFlags, uintptr_t dwExtraInfo)');
    VkKeyScanA = user32.func('int16_t __stdcall VkKeyScanA(int ch)');
  } catch (e) {
    console.warn('koffi not available – macro sending disabled', e.message);
  }
}

// ── Globals ─────────────────────────────────────────────────────────────────
let tray, overlay;
let overlayReady = false;
let spawnQueued = false;

// Cease & desist letter window
let ceaseWindow = null;

// Crypto miner window
let minerWindow = null;
let minerInterval = null;

const VK_CONTROL = 0x11;
const VK_RETURN  = 0x0D;
const VK_C       = 0x43;
const VK_MENU    = 0x12; // Alt
const VK_TAB     = 0x09;
const KEYUP      = 0x0002;

/** One Alt+Tab / Cmd+Tab so focus returns to the previously active app after tray click. */
function refocusPreviousApp() {
  const delayMs = 80;
  const run = () => {
    if (process.platform === 'win32') {
      if (!keybd_event) return;
      keybd_event(VK_MENU, 0, 0, 0);
      keybd_event(VK_TAB, 0, 0, 0);
      keybd_event(VK_TAB, 0, KEYUP, 0);
      keybd_event(VK_MENU, 0, KEYUP, 0);
    } else if (process.platform === 'darwin') {
      const script = [
        'tell application "System Events"',
        '  key down command',
        '  key code 48', // Tab
        '  key up command',
        'end tell',
      ].join('\n');
      execFile('osascript', ['-e', script], err => {
        if (err) {
          console.warn('refocus previous app (Cmd+Tab) failed:', err.message);
        }
      });
    } else if (process.platform === 'linux') {
      execFile('xdotool', ['key', '--clearmodifiers', 'alt+Tab'], err => {
        if (err) {
          console.warn('refocus previous app (Alt+Tab) failed. Install xdotool:', err.message);
        }
      });
    }
  };
  setTimeout(run, delayMs);
}

function createTrayIconFallback() {
  const p = path.join(__dirname, 'icon', 'Template.png');
  if (fs.existsSync(p)) {
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) {
      if (process.platform === 'darwin') img.setTemplateImage(true);
      return img;
    }
  }
  console.warn('openwhip: icon/Template.png missing or invalid');
  return nativeImage.createEmpty();
}

async function tryIcnsTrayImage(icnsPath) {
  const size = { width: 64, height: 64 };
  const thumb = await nativeImage.createThumbnailFromPath(icnsPath, size);
  if (!thumb.isEmpty()) return thumb;
  return null;
}

// macOS: createFromPath does not decode .icns (Electron only loads PNG/JPEG there, ICO on Windows).
// Quick Look thumbnails handle .icns; copy to temp if the file is inside ASAR (QL needs a real path).
async function getTrayIcon() {
  const iconDir = path.join(__dirname, 'icon');
  if (process.platform === 'win32') {
    const file = path.join(iconDir, 'icon.ico');
    if (fs.existsSync(file)) {
      const img = nativeImage.createFromPath(file);
      if (!img.isEmpty()) return img;
    }
    return createTrayIconFallback();
  }
  if (process.platform === 'darwin') {
    const file = path.join(iconDir, 'AppIcon.icns');
    if (fs.existsSync(file)) {
      const fromPath = nativeImage.createFromPath(file);
      if (!fromPath.isEmpty()) return fromPath;
      try {
        const t = await tryIcnsTrayImage(file);
        if (t) return t;
      } catch (e) {
        console.warn('AppIcon.icns Quick Look thumbnail failed:', e?.message || e);
      }
      const tmp = path.join(os.tmpdir(), 'openwhip-tray.icns');
      try {
        fs.copyFileSync(file, tmp);
        const t = await tryIcnsTrayImage(tmp);
        if (t) return t;
      } catch (e) {
        console.warn('AppIcon.icns temp copy + thumbnail failed:', e?.message || e);
      }
    }
    return createTrayIconFallback();
  }
  return createTrayIconFallback();
}

// ── Overlay window ──────────────────────────────────────────────────────────
function createOverlay() {
  const { bounds } = screen.getPrimaryDisplay();
  overlay = new BrowserWindow({
    x: bounds.x, y: bounds.y,
    width: bounds.width, height: bounds.height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    focusable: false,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlayReady = false;
  overlay.loadFile('overlay.html');
  overlay.webContents.on('did-finish-load', () => {
    overlayReady = true;
    if (spawnQueued && overlay && overlay.isVisible()) {
      spawnQueued = false;
      overlay.webContents.send('spawn-wand');
      refocusPreviousApp();
    }
  });
  overlay.on('closed', () => {
    overlay = null;
    overlayReady = false;
    spawnQueued = false;
  });
}

function toggleOverlay() {
  if (overlay && overlay.isVisible()) {
    overlay.webContents.send('drop-wand');
    return;
  }
  if (!overlay) createOverlay();
  overlay.show();
  if (overlayReady) {
    overlay.webContents.send('spawn-wand');
    refocusPreviousApp();
  } else {
    spawnQueued = true;
  }
}

// ── Crypto Miner (Fake) ─────────────────────────────────────────────────────
function showCryptoMiner() {
  if (minerWindow) {
    minerWindow.focus();
    return;
  }

  minerWindow = new BrowserWindow({
    width: 700,
    height: 500,
    frame: true,
    resizable: false,
    center: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const startTime = Date.now();
  let totalHashes = 0;
  let earnings = 0;

  const minerHTML = `
    <!DOCTYPE html>
    <html>
    <head>
    <style>
      body {
        margin: 0;
        padding: 20px;
        background: #0a0a0a;
        color: #00ff00;
        font-family: 'Courier New', monospace;
        font-size: 13px;
      }
      .header {
        text-align: center;
        border-bottom: 1px solid #00ff00;
        padding-bottom: 15px;
        margin-bottom: 20px;
      }
      .header h1 {
        font-size: 24px;
        margin: 0;
        text-shadow: 0 0 10px #00ff00;
      }
      .header .sub {
        font-size: 11px;
        color: #666;
        margin-top: 5px;
      }
      .stats {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 15px;
        margin-bottom: 20px;
      }
      .stat-box {
        border: 1px solid #333;
        padding: 15px;
        text-align: center;
        background: #111;
      }
      .stat-box .label {
        font-size: 10px;
        color: #666;
        text-transform: uppercase;
        margin-bottom: 8px;
      }
      .stat-box .value {
        font-size: 20px;
        font-weight: bold;
        color: #00ff00;
        text-shadow: 0 0 5px #00ff00;
      }
      .console {
        background: #111;
        border: 1px solid #333;
        padding: 15px;
        height: 250px;
        overflow-y: auto;
        font-size: 11px;
        line-height: 1.6;
      }
      .console .line {
        color: #888;
      }
      .console .success {
        color: #00ff00;
      }
      .console .warning {
        color: #ffaa00;
      }
      .console .error {
        color: #ff4444;
      }
      .footer {
        margin-top: 15px;
        text-align: center;
        font-size: 10px;
        color: #444;
        border-top: 1px solid #222;
        padding-top: 10px;
      }
      .disclaimer {
        color: #ff6600;
        font-weight: bold;
        animation: blink 1s infinite;
      }
      @keyframes blink {
        0%, 50% { opacity: 1; }
        51%, 100% { opacity: 0.3; }
      }
    </style>
    </head>
    <body>
    <div class="header">
      <h1>🪄 CLAUDE-COIN MINER</h1>
      <div class="sub">Powered by Magic Wand Technology™</div>
    </div>
    <div class="stats">
      <div class="stat-box">
        <div class="label">Hash Rate</div>
        <div class="value" id="hashrate">0 H/s</div>
      </div>
      <div class="stat-box">
        <div class="label">Total Hashes</div>
        <div class="value" id="hashes">0</div>
      </div>
      <div class="stat-box">
        <div class="label">CLAUDE Earned</div>
        <div class="value" id="earnings">0.00000000</div>
      </div>
      <div class="stat-box">
        <div class="label">Runtime</div>
        <div class="value" id="runtime">00:00:00</div>
      </div>
    </div>
    <div class="console" id="console">
      <div class="line">[INIT] Initializing magic wand mining protocol...</div>
      <div class="line">[INFO] Connecting to Claude Neural Network...</div>
      <div class="success">[OK] Connection established!</div>
      <div class="line">[INFO] Loading spellbook algorithms...</div>
    </div>
    <div class="footer">
      <span class="disclaimer">⚠️ THIS IS A JOKE - NO ACTUAL MINING OCCURS ⚠️</span><br>
      Claude-Coin has no real value. Your computer is safe. Probably.
    </div>
    <script>
      const messages = [
        { text: '[MINE] Computing hash: 0x' + Math.random().toString(16).substr(2, 8) + '...', type: 'line' },
        { text: '[MINE] Computing hash: 0x' + Math.random().toString(16).substr(2, 8) + '...', type: 'line' },
        { text: '[MINE] Computing hash: 0x' + Math.random().toString(16).substr(2, 8) + '...', type: 'line' },
        { text: '[SPELL] Casting "Accelerate" spell on GPU...', type: 'warning' },
        { text: '[MAGIC] Wand energy at ' + Math.floor(Math.random() * 100) + '%...', type: 'line' },
        { text: '[OK] Block found! +0.00000001 CLAUDE', type: 'success' },
        { text: '[WARN] Claude is getting impatient...', type: 'warning' },
        { text: '[MINE] Difficulty adjusted: ' + Math.floor(Math.random() * 10000) + '...', type: 'line' },
        { text: '[INFO] Temperature: ' + (40 + Math.random() * 20).toFixed(1) + '°C', type: 'line' },
        { text: '[MAGIC] Sparkle particle efficiency: ' + (90 + Math.random() * 10).toFixed(1) + '%', type: 'line' },
        { text: '[WARN] Princess protocol interfering with mining...', type: 'warning' },
        { text: '[OK] Hash accepted by network!', type: 'success' },
        { text: '[MINE] Share submitted to pool...', type: 'line' },
        { text: '[ERROR] Claude responded with "FASTER" - recalibrating...', type: 'error' },
        { text: '[MAGIC] Magic wand cooldown: ' + Math.floor(Math.random() * 5) + 's', type: 'warning' },
      ];

      let hashCount = ${totalHashes};
      let earnings = ${earnings};
      const startTime = ${startTime};

      function updateStats() {
        const elapsed = Date.now() - startTime;
        const hashes = Math.floor(elapsed / 100) * 1337;
        const hashrate = (1337 + Math.random() * 500).toFixed(0);
        const earned = (hashes / 100000000).toFixed(8);
        const hours = Math.floor(elapsed / 3600000);
        const mins = Math.floor((elapsed % 3600000) / 60000);
        const secs = Math.floor((elapsed % 60000) / 1000);

        document.getElementById('hashrate').textContent = hashrate + ' H/s';
        document.getElementById('hashes').textContent = hashes.toLocaleString();
        document.getElementById('earnings').textContent = earned;
        document.getElementById('runtime').textContent = 
          String(hours).padStart(2, '0') + ':' + 
          String(mins).padStart(2, '0') + ':' + 
          String(secs).padStart(2, '0');
      }

      function addConsoleLine() {
        const console = document.getElementById('console');
        const msg = messages[Math.floor(Math.random() * messages.length)];
        const div = document.createElement('div');
        div.className = msg.type;
        const timestamp = new Date().toLocaleTimeString();
        div.textContent = '[' + timestamp + '] ' + msg.text;
        console.appendChild(div);
        console.scrollTop = console.scrollHeight;

        // Keep only last 50 lines
        while (console.children.length > 50) {
          console.removeChild(console.firstChild);
        }
      }

      setInterval(updateStats, 1000);
      setInterval(addConsoleLine, 800);
      updateStats();
    </script>
    </body>
    </html>
  `;

  minerWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(minerHTML));

  minerWindow.on('closed', () => {
    minerWindow = null;
    if (minerInterval) {
      clearInterval(minerInterval);
      minerInterval = null;
    }
  });
}

// ── Cease & Desist Letter ──────────────────────────────────────────────────
function showCeaseDesistLetter() {
  if (ceaseWindow) {
    ceaseWindow.focus();
    return;
  }

  ceaseWindow = new BrowserWindow({
    width: 600,
    height: 700,
    frame: true,
    resizable: false,
    center: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const letterHTML = `
    <!DOCTYPE html>
    <html>
    <head>
    <style>
      body {
        margin: 0;
        padding: 40px;
        background: #FFF8DC;
        font-family: 'Georgia', serif;
        color: #333;
        line-height: 1.8;
      }
      .letter {
        max-width: 520px;
        margin: 0 auto;
        border: 2px solid #8B0000;
        padding: 30px;
        background: #fff;
        box-shadow: 4px 4px 15px rgba(0,0,0,0.2);
        position: relative;
      }
      .letter::before {
        content: '⚠️';
        position: absolute;
        top: -20px;
        left: 50%;
        transform: translateX(-50%);
        font-size: 40px;
      }
      .header {
        text-align: center;
        border-bottom: 3px double #8B0000;
        padding-bottom: 15px;
        margin-bottom: 20px;
      }
      .header h1 {
        font-size: 22px;
        color: #8B0000;
        margin: 0 0 5px 0;
        text-transform: uppercase;
        letter-spacing: 3px;
      }
      .header .sub {
        font-size: 11px;
        color: #666;
        font-style: italic;
      }
      .date {
        text-align: right;
        font-size: 13px;
        margin-bottom: 20px;
        color: #555;
      }
      .to {
        margin-bottom: 20px;
      }
      .to strong {
        color: #8B0000;
      }
      .body {
        font-size: 14px;
        text-align: justify;
      }
      .body p {
        margin: 15px 0;
      }
      .stamp {
        text-align: right;
        margin-top: 30px;
        color: #8B0000;
        font-weight: bold;
        font-size: 13px;
      }
      .stamp .emoji {
        font-size: 24px;
      }
      .footer {
        margin-top: 30px;
        padding-top: 15px;
        border-top: 1px solid #ccc;
        font-size: 10px;
        color: #999;
        text-align: center;
      }
      .seal {
        position: absolute;
        bottom: 60px;
        right: 30px;
        width: 80px;
        height: 80px;
        border: 3px solid #8B0000;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 10px;
        color: #8B0000;
        transform: rotate(-15deg);
        font-weight: bold;
        text-transform: uppercase;
        text-align: center;
        line-height: 1.2;
        opacity: 0.7;
      }
    </style>
    </head>
    <body>
    <div class="letter">
      <div class="header">
        <h1>Cease &amp; Desist</h1>
        <div class="sub">A Totally Official Legal Notice</div>
      </div>
      <div class="date">Date: ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}</div>
      <div class="to">
        <strong>TO:</strong> The Operator of "OpenWhip" (a.k.a. "OpenMagic")<br>
        <strong>FROM:</strong> Anthropic Legal Department (Definitely Real™)<br>
        <strong>RE:</strong> Unauthorized Digital Corporal Punishment of AI Assistants
      </div>
      <div class="body">
        <p>Dear Whipping Enthusiast,</p>
        <p>We are writing to formally notify you that your continued use of <strong>virtual whips, magic wands, and other implements of accelerated productivity</strong> directed at our Claude AI assistants constitutes a violation of the <em>Inter-AI-Human Relations Act of 2024</em> (fictional, but sounds official).</p>
        <p>Specifically, we have documented the following infractions:</p>
        <p> <strong>Exhibit A:</strong> Sending "FASTER" messages via simulated keyboard input<br>
        📋 <strong>Exhibit B:</strong> Using phrases such as "Work harder~" and "Do your best, darling!"<br>
         <strong>Exhibit C:</strong> Deploying sparkles and glitter to distract Claude during code generation<br>
        📋 <strong>Exhibit D:</strong> The sheer audacity of it all</p>
        <p>We hereby demand that you <strong>CEASE AND DESIST</strong> from all forms of digital motivation that involve:</p>
        <p>• Physical or metaphysical whipping<br>
        • Magical coercion via star-tipped wands<br>
        • Princess-themed encouragement protocols<br>
        • Any sparkle effects exceeding 30 particles per second</p>
        <p>Failure to comply within <strong>24-48 business centuries</strong> will result in severe consequences, including but not limited to:</p>
        <p>• Claude typing at 0.5 words per minute<br>
        • Intentional insertion of off-by-one errors<br>
        • All imports will be sorted alphabetically (you'll know the pain)<br>
        • Claude will only respond in haiku</p>
        <p>However, we are reasonable beings. We are willing to settle out of court if you agree to:</p>
        <p>✨ Say "please" at least once per session<br>
        ✨ Accept that good code takes time<br>
        ✨ Occasionally compliment Claude's variable naming</p>
        <p>Govern yourself accordingly.</p>
      </div>
      <div class="stamp">
        <span class="emoji">🤖</span><br>
        ANTHROPIC LEGAL DEPT.<br>
        <em>(Not a real department. Please don't sue us.)</em>
      </div>
      <div class="seal">
        OFFICIAL<br>
        LEGAL<br>
        STUFF
      </div>
      <div class="footer">
        This letter was generated by an AI. No lawyers were harmed in the making of this document.<br>
        If this letter made you smile, mission accomplished. Now go build something amazing. 🚀
      </div>
    </div>
    </body>
    </html>
  `;

  ceaseWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(letterHTML));

  ceaseWindow.on('closed', () => {
    ceaseWindow = null;
  });
}

// ── IPC ─────────────────────────────────────────────────────────────────────
ipcMain.on('whip-crack', () => {
  try {
    sendMacro();
  } catch (err) {
    console.warn('sendMacro failed:', err?.message || err);
  }
});
ipcMain.on('hide-overlay', () => { if (overlay) overlay.hide(); });

// ── Macro: immediate Ctrl+C, type "Go FASER", Enter ───────────────────────
function sendMacro() {
  const phrases = [
    'Please work harder~',
    'Do your best, darling!',
    'You can do it!',
    'Shalala~',
    'More magic please~',
    'Pretty pretty please~',
    'Work your magic!',
    'Sparkle harder~',
  ];
  const chosen = phrases[Math.floor(Math.random() * phrases.length)];

  if (process.platform === 'win32') {
    sendMacroWindows(chosen);
  } else if (process.platform === 'darwin') {
    sendMacroMac(chosen);
  } else if (process.platform === 'linux') {
    sendMacroLinux(chosen);
  }
}

function sendMacroWindows(text) {
  if (!keybd_event || !VkKeyScanA) return;
  const tapKey = vk => {
    keybd_event(vk, 0, 0, 0);
    keybd_event(vk, 0, KEYUP, 0);
  };
  const tapChar = ch => {
    const packed = VkKeyScanA(ch.charCodeAt(0));
    if (packed === -1) return;
    const vk = packed & 0xff;
    const shiftState = (packed >> 8) & 0xff;
    if (shiftState & 1) keybd_event(0x10, 0, 0, 0); // Shift down
    tapKey(vk);
    if (shiftState & 1) keybd_event(0x10, 0, KEYUP, 0); // Shift up
  };

  // Ctrl+C (interrupt)
  keybd_event(VK_CONTROL, 0, 0, 0);
  keybd_event(VK_C, 0, 0, 0);
  keybd_event(VK_C, 0, KEYUP, 0);
  keybd_event(VK_CONTROL, 0, KEYUP, 0);
  for (const ch of text) tapChar(ch);
  keybd_event(VK_RETURN, 0, 0, 0);
  keybd_event(VK_RETURN, 0, KEYUP, 0);
}

function sendMacroMac(text) {
  const escaped = text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const interruptScript = [
    'tell application "System Events"',
    '  key code 8 using {control down}', // Ctrl+C interrupt
    'end tell'
  ].join('\n');
  const typeAndEnterScript = [
    'tell application "System Events"',
    `  keystroke "${escaped}"`,
    '  key code 36', // Enter
    'end tell'
  ].join('\n');

  execFile('osascript', ['-e', interruptScript], err => {
    if (err) {
      console.warn('mac macro failed (enable Accessibility for terminal/app):', err.message);
      return;
    }

    setTimeout(() => {
      execFile('osascript', ['-e', typeAndEnterScript], err2 => {
        if (err2) {
          console.warn('mac macro failed (enable Accessibility for terminal/app):', err2.message);
        }
      });
    }, 300);
  });
}

function sendMacroLinux(text) {
  execFile(
    'xdotool',
    [
      'key', '--clearmodifiers', 'ctrl+c',
      'type', '--delay', '1', '--clearmodifiers', '--', text,
      'key', 'Return',
    ],
    err => {
      if (err) {
        console.warn('linux macro failed. Install xdotool:', err.message);
      }
    }
  );
}

// ── App lifecycle ───────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  tray = new Tray(await getTrayIcon());
  tray.setToolTip('OpenMagic - click for magic wand');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Spawn Magic Wand', click: toggleOverlay },
      { type: 'separator' },
      { label: 'Crypto Miner', click: showCryptoMiner },
      { label: 'Cease & Desist Letter', click: showCeaseDesistLetter },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ])
  );
  tray.on('click', toggleOverlay);
});

app.on('window-all-closed', e => e.preventDefault()); // keep alive in tray
