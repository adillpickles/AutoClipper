; Inno Setup 6 installer script for AutoClipper (per-user, no admin required).
; Built by scripts/package_windows.py via ISCC.exe with:
;   /DAppVersion=<semver> /DSourceDir=<staged-dir> /DOutputDir=<output-dir>

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef SourceDir
  #error "SourceDir must be defined"
#endif
#ifndef OutputDir
  #define OutputDir "dist"
#endif

[Setup]
AppId={{8F5E3B7A-4C91-4E2A-9B3E-7D6A1F2C8E40}
AppName=AutoClipper
AppVersion={#AppVersion}
AppVerName=AutoClipper {#AppVersion}
AppPublisher=AutoClipper
AppPublisherURL=https://adillpickles.github.io/AutoClipper/
AppSupportURL=https://github.com/adillpickles/AutoClipper/issues
AppUpdatesURL=https://github.com/adillpickles/AutoClipper/releases
AppMutex=Local\AutoClipper-Running
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\AutoClipper
DisableProgramGroupPage=yes
DisableWelcomePage=no
OutputDir={#OutputDir}
OutputBaseFilename=AutoClipper-Setup
SetupIconFile={#SourceDir}\AutoClipper.ico
UninstallDisplayIcon={app}\AutoClipper.exe
UninstallDisplayName=AutoClipper
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
LicenseFile={#SourceDir}\LICENSE

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; Clear managed application files from an earlier version before unpacking the new payload so
; removed Python modules or web assets don't linger across upgrades. Keep .venv, Python/uv
; caches, and user data in %LOCALAPPDATA%\AutoClipper intact.
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime\uv"
Type: filesandordirs; Name: "{app}\runtime\node"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\AutoClipper"; Filename: "{app}\AutoClipper.exe"; IconFilename: "{app}\AutoClipper.ico"; Comment: "Find and export highlights from Twitch VODs"
Name: "{autoprograms}\Repair AutoClipper"; Filename: "{app}\AutoClipper.exe"; Parameters: "--repair"; IconFilename: "{app}\AutoClipper.ico"; Comment: "Reinstall AutoClipper's Python environment and captions"
Name: "{autodesktop}\AutoClipper"; Filename: "{app}\AutoClipper.exe"; IconFilename: "{app}\AutoClipper.ico"; Comment: "Find and export highlights from Twitch VODs"; Tasks: desktopicon

[Run]
Filename: "{app}\AutoClipper.exe"; Description: "{cm:LaunchProgram,AutoClipper}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Remove runtime caches, bytecode (__pycache__), Next.js route caches, and the Python
; environment created inside the install folder after installation.
; User data in %LOCALAPPDATA%\AutoClipper is intentionally left untouched.
Type: filesandordirs; Name: "{app}\.venv"
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\app"
Type: dirifempty; Name: "{app}"
