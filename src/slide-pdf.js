// SDOC — PDF export via headless Chrome.
// Zero dependencies: uses child_process to shell out to the system Chrome/Chromium.

const { execFile } = require("child_process");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const CHROME_PATHS = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  linux: [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ],
  win32: [
    path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
  ],
};

function findChrome() {
  if (process.env.CHROME_PATH) {
    return process.env.CHROME_PATH;
  }

  const platform = os.platform();
  const candidates = CHROME_PATHS[platform] || [];

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      try {
        const result = execFileSync("which", [candidate], { encoding: "utf-8" }).trim();
        if (result) return result;
      } catch {
        // not found, try next
      }
    }
  }

  return null;
}

// The name and full version of the browser at `chromePath` (findChrome()'s
// when omitted), as "Google Chrome 158.0.8127.108", or null when it cannot
// be told. Read from files where the platform keeps it, so finding out costs
// no browser launch: the bundle's Info.plist on macOS, and on Windows the
// folder named for the version beside chrome.exe, since `chrome.exe
// --version` prints nothing there. Elsewhere `--version` prints exactly this.
// On Windows an update that is staged but not yet applied leaves a second
// version folder, and which of the two chrome.exe runs cannot be told from
// the folders alone, so both are named rather than one guessed.
// The PDF's own producer string is no help: Chrome reports 158.0.0.0.
function chromeBuild(chromePath) {
  const chrome = chromePath || findChrome();
  if (!chrome) return null;
  try {
    const app = /^(.*?([^/]+)\.app)\/Contents\/MacOS\/[^/]+$/.exec(chrome);
    if (app) {
      const plist = fs.readFileSync(path.join(app[1], "Contents", "Info.plist"), "utf-8");
      const version = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
      if (version) return `${app[2]} ${version[1].trim()}`;
    }
    if (/\.exe$/i.test(chrome)) {
      const dir = path.dirname(chrome);
      const versions = fs.readdirSync(dir).filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n));
      versions.sort((a, b) => {
        const x = a.split(".").map(Number);
        const y = b.split(".").map(Number);
        for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return y[i] - x[i];
        return 0;
      });
      if (!versions.length) return null;
      const name = `${path.basename(chrome, path.extname(chrome))} ${versions[0]}`;
      return versions.length === 1 ? name : `${name} or ${versions.slice(1).join(" or ")} (an update is staged)`;
    }
    const out = execFileSync(chrome, ["--version"], {
      encoding: "utf-8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

// Generic PDF export. Options:
//   paperWidth  — inches (default 8.27 = A4)
//   paperHeight — inches (default 11.69 = A4)
//   noHeaderFooter — suppress Chrome header/footer (default true)
function chromePdf(htmlPath, pdfPath, options = {}) {
  return new Promise((resolve, reject) => {
    const chrome = findChrome();
    if (!chrome) {
      reject(new Error(
        "Chrome/Chromium not found. Install Google Chrome or set CHROME_PATH environment variable."
      ));
      return;
    }

    const fileUrl = "file://" + path.resolve(htmlPath);
    const resolvedPdf = path.resolve(pdfPath);
    // Chrome does not create the folder, and when it cannot write the file it
    // says nothing and exits 0 — so a missing folder printed "PDF: <path>"
    // and wrote nothing. The folder is made here, as the HTML build makes its
    // own, and the file is checked for afterwards rather than assumed.
    fs.mkdirSync(path.dirname(resolvedPdf), { recursive: true });
    const started = Date.now();

    // Use a temporary user-data-dir so headless Chrome doesn't conflict
    // with any running browser session (Chrome 112+ new headless shares
    // the browser process by default, which corrupts PDF output).
    const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-chrome-"));

    const paperWidth = options.paperWidth ?? 8.27;
    const paperHeight = options.paperHeight ?? 11.69;

    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--user-data-dir=" + tmpProfile,
      "--print-to-pdf=" + resolvedPdf,
      "--print-to-pdf-paper-width=" + paperWidth,
      "--print-to-pdf-paper-height=" + paperHeight,
    ];

    if (options.noHeaderFooter !== false) {
      args.push("--no-pdf-header-footer");
    }

    args.push(fileUrl);

    execFile(chrome, args, { timeout: 30000 }, (err, _stdout, stderr) => {
      // The profile, synchronously and loudly. This was an async rm with an
      // empty callback — the bug slide-geometry.js already paid for: a Chrome
      // helper still writing makes the last rmdir fail ENOTEMPTY, which
      // `force` does not cover, and the error went nowhere. Every PDF export
      // left about 3MB behind in the temp folder. Retries cover the helper
      // that has not quite stopped.
      try {
        fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (rmErr) {
        console.error(
          `sdoc: could not remove the Chrome profile ${tmpProfile} (${rmErr.code || rmErr.message}). ` +
          "Something is still writing to it; it will be left on disk."
        );
      }

      if (err) {
        reject(new Error(`Chrome PDF export failed: ${err.message}\n${stderr}`));
        return;
      }
      // Written by this run, not left over from an earlier one. The clock is
      // given a second's grace for a filesystem that stores whole seconds.
      let written = null;
      try { written = fs.statSync(resolvedPdf); } catch (e) { written = null; }
      if (!written || !written.isFile() || written.size === 0 || written.mtimeMs < started - 1000) {
        reject(new Error(`Chrome reported success but wrote no PDF at ${resolvedPdf}\n${stderr || ""}`.trim()));
        return;
      }
      resolve(resolvedPdf);
    });
  });
}

// Slide PDF: landscape at the theme's page size, defaulting to the 13.333 x
// 7.5 in box that matches the default 1280 x 720 design box at 96 dpi. A theme
// declaring a different box in theme.json must print at its own size, or the
// slide overflows the page and Chrome clips it.
function exportSlidePdf(htmlPath, pdfPath, page) {
  return chromePdf(htmlPath, pdfPath, {
    paperWidth: (page && page.width) || 13.333,
    paperHeight: (page && page.height) || 7.5,
  });
}

// Document PDF: A4 portrait (8.27 x 11.69 inches)
function exportDocPdf(htmlPath, pdfPath) {
  return chromePdf(htmlPath, pdfPath);
}

module.exports = { findChrome, chromeBuild, exportSlidePdf, exportDocPdf, chromePdf };
