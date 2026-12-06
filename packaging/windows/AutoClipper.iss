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
; Pages: welcome, shortcut, installing, finish. AutoClipper always goes to its own per-user
; folder; a /DIR= that already holds someone else's files is refused (see PrepareToInstall).
DisableProgramGroupPage=yes
DisableWelcomePage=no
DisableDirPage=yes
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
; caches, and user data in %LOCALAPPDATA%\AutoClipper intact. Only in a folder AutoClipper owns.
Type: filesandordirs; Name: "{app}\app"; Check: OwnsInstallDir
Type: filesandordirs; Name: "{app}\runtime\uv"; Check: OwnsInstallDir
Type: filesandordirs; Name: "{app}\runtime\node"; Check: OwnsInstallDir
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
; User data in %LOCALAPPDATA%\AutoClipper is intentionally left untouched. Setup only installs
; into an empty folder or one AutoClipper already owns, so these folders are AutoClipper's.
Type: filesandordirs; Name: "{app}\.venv"
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\app"
Type: files; Name: "{app}\autoclipper-install.marker"
Type: dirifempty; Name: "{app}"

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{8F5E3B7A-4C91-4E2A-9B3E-7D6A1F2C8E40}_is1';
  PythonRegistryKey = 'Software\Python\Astral';
  MarkerName = 'autoclipper-install.marker';

function DirIsEmpty(Dir: String): Boolean;
var
  Rec: TFindRec;
begin
  Result := True;
  if FindFirst(AddBackslash(Dir) + '*', Rec) then
  begin
    try
      repeat
        if (Rec.Name <> '.') and (Rec.Name <> '..') then
        begin
          Result := False;
          Break;
        end;
      until not FindNext(Rec);
    finally
      FindClose(Rec);
    end;
  end;
end;

// True when the install folder is new, empty or already AutoClipper's: it holds the marker
// this installer writes, or it is the folder of the AutoClipper install Windows has on record.
function OwnsInstallDir: Boolean;
var
  Dir, Recorded: String;
begin
  Dir := RemoveBackslash(ExpandConstant('{app}'));
  Result := (not DirExists(Dir)) or DirIsEmpty(Dir) or FileExists(Dir + '\' + MarkerName);
  if (not Result) and RegQueryStringValue(HKA, UninstallKey, 'InstallLocation', Recorded) then
    Result := (CompareText(RemoveBackslash(Recorded), Dir) = 0) and FileExists(Dir + '\AutoClipper.exe');
end;

// Refuse a folder that already holds someone else's files, before anything is deleted or copied.
// A silent install exits with code 7 and leaves the folder as it was.
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not OwnsInstallDir then
    Result := 'This folder already has other files in it, so AutoClipper won''t install there. Choose an empty folder.';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Dir: String;
begin
  // Mark the folder as AutoClipper's before any file goes in, so a later upgrade or a retry
  // after an interrupted install is allowed.
  if CurStep = ssInstall then
  begin
    Dir := ExpandConstant('{app}');
    ForceDirectories(Dir);
    SaveStringToFile(AddBackslash(Dir) + MarkerName, 'AutoClipper install folder. Leave this file here.' + #13#10, False);
  end;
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
