; ZCode Windows Installer Script (Inno Setup 6)
; 编译入口: packages/desktop/scripts/build-inno-installer.mjs

#ifndef AppName
  #define AppName "ZCode"
#endif
#ifndef AppVersion
  #define AppVersion "4.2.0"
#endif
#ifndef AppId
  #define AppId "dev.zcode.app"
#endif
#ifndef AppExeName
  #define AppExeName "ZCode.exe"
#endif
#ifndef AppArch
  #define AppArch "x64"
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\win-unpacked"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "ZCode-4.2.0-win-x64"
#endif
#ifndef SetupIconFile
  #define SetupIconFile "icon_installer.ico"
#endif
#ifndef CompressionLevel
  #define CompressionLevel "lzma2/fast"
#endif

[Setup]
AppId={{{#AppId}}}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
VersionInfoVersion={#AppVersion}
AppPublisher=ZCode
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
AllowNoIcons=yes
PrivilegesRequired=lowest
; 允许通过命令行 /ALLUSERS 或 /CURRENTUSER 覆盖安装范围；避免使用 dialog 导致 /VERYSILENT 静默升级弹窗阻塞
PrivilegesRequiredOverridesAllowed=commandline
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
SetupIconFile={#SetupIconFile}
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName}
Compression={#CompressionLevel}
SolidCompression=no
WizardStyle=modern
CloseApplications=force
CloseApplicationsFilter=*.exe,*.dll,*.node
RestartApplications=no
ChangesAssociations=yes
#if AppArch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif

[Languages]
#ifdef HasChineseSimplified
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
#endif
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"; AppUserModelID: "{#AppId}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; AppUserModelID: "{#AppId}"; Tasks: desktopicon

[Registry]
; 注册 zcode:// 协议（跟随当前安装范围 HKA，卸载时自动清理）
Root: HKA; Subkey: "Software\Classes\zcode"; ValueType: string; ValueName: ""; ValueData: "URL:{#AppName} Protocol"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\zcode"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKA; Subkey: "Software\Classes\zcode\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#AppExeName},0"
Root: HKA; Subkey: "Software\Classes\zcode\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExeName}"" ""%1"""

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(AppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
