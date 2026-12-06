; Inno Setup 6 installer script for AutoClipper (per-user, no admin required).
; Built by scripts/package_windows.py via ISCC.exe with:
;   /DAppVersion=<semver> /DSourceDir=<staged-dir> /DOutputDir=<output-dir> /DWizardDir=<artwork-dir>

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef SourceDir
  #error "SourceDir must be defined"
#endif
#ifndef OutputDir
  #define OutputDir "dist"
#endif
#ifndef WizardDir
  #error "WizardDir must be defined"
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
; Pages: welcome, folder (first install only), shortcut, installing, finish.
DisableProgramGroupPage=yes
DisableWelcomePage=no
DisableDirPage=auto
DisableReadyPage=yes
OutputDir={#OutputDir}
OutputBaseFilename=AutoClipper-Setup
SetupIconFile={#SourceDir}\AutoClipper.ico
UninstallDisplayIcon={app}\AutoClipper.exe
UninstallDisplayName=AutoClipper
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2
SolidCompression=yes
; Dark like the app, with the purple mark on the welcome and finish pages and in the header.
WizardStyle=modern dark
WizardImageFile={#WizardDir}\wizard-image-1.bmp,{#WizardDir}\wizard-image-2.bmp,{#WizardDir}\wizard-image-3.bmp,{#WizardDir}\wizard-image-4.bmp,{#WizardDir}\wizard-image-5.bmp
WizardSmallImageFile={#WizardDir}\wizard-small-1.bmp,{#WizardDir}\wizard-small-2.bmp,{#WizardDir}\wizard-small-3.bmp,{#WizardDir}\wizard-small-4.bmp,{#WizardDir}\wizard-small-5.bmp
WizardImageAlphaFormat=premultiplied
WizardImageStretch=no
WizardImageBackColor=$100E0E
; The first launch downloads Python and its packages into the install folder (about 1 GB).
ExtraDiskSpaceRequired=1073741824
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
; Plainer than Inno Setup's stock wording.
WelcomeLabel1=Install AutoClipper
WelcomeLabel2=AutoClipper finds the best moments in Twitch VODs and turns them into clips.
ClickNext=Choose Next to continue, or Cancel to stop.
SelectDirBrowseLabel=Choose Next to install here, or Browse to pick another folder.
SelectTasksLabel2=Pick any extras, then choose Next.
ClickFinish=Choose Finish to close Setup.
FinishedHeadingLabel=AutoClipper is installed
FinishedLabelNoIcons=The first time it opens, AutoClipper downloads its components once.
FinishedLabel=The first time it opens, AutoClipper downloads its components once.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; Clear managed application files from an earlier version before unpacking the new payload so
; removed Python modules or web assets don't linger across upgrades. Keep .venv, Python/uv
; caches, and user data in %LOCALAPPDATA%\AutoClipper intact.
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\runtime\uv"
Type: filesandordirs; Name: "{app}\runtime\node"
; Earlier builds had a Repair shortcut; Repair is now Modify in Windows' Installed apps.
Type: files; Name: "{autoprograms}\Repair AutoClipper.lnk"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\AutoClipper"; Filename: "{app}\AutoClipper.exe"; IconFilename: "{app}\AutoClipper.ico"; Comment: "Find and export highlights from Twitch VODs"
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

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F5E3B7A-4C91-4E2A-9B3E-7D6A1F2C8E40}_is1';
  PythonRegistryKey = 'Software\Python\Astral';

procedure CurStepChanged(CurStep: TSetupStep);
begin
  // Repair is Windows' Modify button for AutoClipper (Settings > Apps > Installed apps):
  // it reruns the first-launch setup.
  if CurStep = ssPostInstall then
  begin
    RegWriteStringValue(HKA, UninstallKey, 'ModifyPath', '"' + ExpandConstant('{app}\AutoClipper.exe') + '" --repair');
    RegWriteDWordValue(HKA, UninstallKey, 'NoModify', 0);
  end;
end;

function IsUnderApp(Path: String): Boolean;
var
  AppDir: String;
begin
  AppDir := Lowercase(AddBackslash(ExpandConstant('{app}')));
  Result := (Path <> '') and (Pos(AppDir, Lowercase(AddBackslash(Path))) = 1);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Names: TArrayOfString;
  I: Integer;
  InstallPath: String;
begin
  // Earlier test builds let uv register their Python under HKCU\Software\Python\Astral.
  // Remove only the entries that point into this install folder.
  if CurUninstallStep = usPostUninstall then
  begin
    if RegGetSubkeyNames(HKCU, PythonRegistryKey, Names) then
    begin
      for I := 0 to GetArrayLength(Names) - 1 do
      begin
        if RegQueryStringValue(HKCU, PythonRegistryKey + '\' + Names[I] + '\InstallPath', '', InstallPath)
          and IsUnderApp(InstallPath) then
          RegDeleteKeyIncludingSubkeys(HKCU, PythonRegistryKey + '\' + Names[I]);
      end;
    end;
  end;
end;
