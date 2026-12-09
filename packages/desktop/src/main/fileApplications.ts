import { constants } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { extname, win32 } from "node:path";

export interface FileApplicationDef {
  id: string;
  name: string;
  appPath: string;
  appPathCandidates?: string[];
  command: null;
  fileExtensions: readonly string[];
  executableNames?: string[];
  windowsVersionRoots?: string[];
  launchArgs?: string[];
}

const queryAppPath = (key: string): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      "reg.exe",
      ["query", key, "/ve"],
      { windowsHide: true, timeout: 2000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
const OFFICE = ["docx", "pptx", "xlsx"];
const MEDIA = ["mp3", "mp4"];

function windows(
  id: string,
  name: string,
  relativePaths: string[],
  fileExtensions: string[],
  executableNames: string[],
): FileApplicationDef {
  const roots = [
    ...new Set(
      [
        process.env.ProgramFiles,
        process.env["ProgramFiles(x86)"],
        `${process.env.SystemDrive || "C:"}\\Program Files`,
        `${process.env.SystemDrive || "C:"}\\Program Files (x86)`,
        process.env.LOCALAPPDATA,
      ].filter((value): value is string => Boolean(value)),
    ),
  ];
  const paths = roots.flatMap((root) => relativePaths.map((path) => win32.join(root, path)));
  return {
    id,
    name,
    appPath: paths[0] ?? "",
    appPathCandidates: paths.slice(1),
    command: null,
    fileExtensions,
    executableNames,
  };
}

export function getFileApplicationDefs(
  platform: NodeJS.Platform = process.platform,
): FileApplicationDef[] {
  if (platform === "win32") {
    const wps = windows(
      "wps",
      "WPS Office",
      ["Kingsoft/WPS Office/ksolaunch.exe", "Kingsoft/WPS Office/wps.exe"],
      ["pdf", ...OFFICE],
      ["ksolaunch.exe", "wps.exe"],
    );
    wps.windowsVersionRoots = [
      win32.join(process.env.LOCALAPPDATA || "", "Kingsoft", "WPS Office"),
      ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
        .filter((root): root is string => Boolean(root))
        .map((root) => win32.join(root, "Kingsoft", "WPS Office")),
    ];
    return [
      windows(
        "adobe-acrobat",
        "Adobe Acrobat",
        ["Adobe/Acrobat DC/Acrobat/Acrobat.exe"],
        ["pdf"],
        ["Acrobat.exe"],
      ),
      windows(
        "adobe-reader",
        "Adobe Acrobat Reader",
        ["Adobe/Acrobat Reader DC/Reader/AcroRd32.exe", "Adobe/Reader 11.0/Reader/AcroRd32.exe"],
        ["pdf"],
        ["AcroRd32.exe"],
      ),
      windows(
        "foxit",
        "Foxit PDF Reader",
        ["Foxit Software/Foxit PDF Reader/FoxitPDFReader.exe"],
        ["pdf"],
        ["FoxitPDFReader.exe"],
      ),
      windows(
        "word",
        "Microsoft Word",
        ["Microsoft Office/root/Office16/WINWORD.EXE", "Microsoft Office/Office16/WINWORD.EXE"],
        ["docx"],
        ["WINWORD.EXE"],
      ),
      windows(
        "powerpoint",
        "Microsoft PowerPoint",
        ["Microsoft Office/root/Office16/POWERPNT.EXE", "Microsoft Office/Office16/POWERPNT.EXE"],
        ["pptx"],
        ["POWERPNT.EXE"],
      ),
      windows(
        "excel",
        "Microsoft Excel",
        ["Microsoft Office/root/Office16/EXCEL.EXE", "Microsoft Office/Office16/EXCEL.EXE"],
        ["xlsx"],
        ["EXCEL.EXE"],
      ),
      wps,
      {
        ...windows(
          "libreoffice-writer",
          "LibreOffice Writer",
          ["LibreOffice/program/soffice.exe"],
          ["docx"],
          ["soffice.exe"],
        ),
        launchArgs: ["--writer"],
      },
      {
        ...windows(
          "libreoffice-impress",
          "LibreOffice Impress",
          ["LibreOffice/program/soffice.exe"],
          ["pptx"],
          ["soffice.exe"],
        ),
        launchArgs: ["--impress"],
      },
      {
        ...windows(
          "libreoffice-calc",
          "LibreOffice Calc",
          ["LibreOffice/program/soffice.exe"],
          ["xlsx"],
          ["soffice.exe"],
        ),
        launchArgs: ["--calc"],
      },
      windows(
        "edge",
        "Microsoft Edge",
        ["Microsoft/Edge/Application/msedge.exe"],
        ["pdf"],
        ["msedge.exe"],
      ),
      windows(
        "windows-media-player",
        "Windows Media Player",
        ["Windows Media Player/wmplayer.exe"],
        MEDIA,
        ["wmplayer.exe"],
      ),
      windows("vlc", "VLC", ["VideoLAN/VLC/vlc.exe"], MEDIA, ["vlc.exe"]),
      windows(
        "potplayer",
        "PotPlayer",
        ["DAUM/PotPlayer/PotPlayerMini64.exe", "DAUM/PotPlayer/PotPlayerMini.exe"],
        ["mp4"],
        ["PotPlayerMini64.exe", "PotPlayerMini.exe"],
      ),
    ];
  }
  return [];
}

export function matchesFileApplication(def: FileApplicationDef, filePath?: string): boolean {
  const extension = filePath ? extname(filePath.replace(/\\/g, "/")).slice(1).toLowerCase() : "";
  return def.fileExtensions.includes(extension);
}

export async function resolveFileApplicationPath(
  def: FileApplicationDef,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const candidates = [def.appPath, ...(def.appPathCandidates ?? [])];
  async function findPath(): Promise<string | null> {
    for (const path of candidates) {
      try {
        await access(path, constants.F_OK);
        return path;
      } catch {
        /* 未安装的可选应用不进入列表。 */
      }
    }
    return null;
  }
  const direct = await findPath();
  if (direct || platform !== "win32") return direct;
  for (const name of def.executableNames ?? []) {
    for (const hive of ["HKCU", "HKLM"]) {
      try {
        const stdout = await queryAppPath(
          `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${name}`,
        );
        const path = stdout
          .match(/REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/)?.[1]
          ?.trim()
          .replace(/^"|"$/g, "")
          .replace(/%([^%]+)%/g, (_, key: string) => process.env[key] || `%${key}%`);
        if (path && (await stat(path)).isFile()) return path;
      } catch {
        /* 非标准安装位置通过系统 App Paths 查找，缺失是正常情况。 */
      }
    }
  }
  for (const root of def.windowsVersionRoots ?? []) {
    try {
      const entries = await readdir(root, { withFileTypes: true });
      for (const entry of entries
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }))) {
        for (const name of def.executableNames ?? [])
          candidates.push(win32.join(root, entry.name, "office6", name));
      }
    } catch {
      /* WPS 版本目录可能不存在。 */
    }
  }
  return findPath();
}
