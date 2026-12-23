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
AppPublisherURL=https://getautoclipper.vercel.app/
AppSupportURL=https://github.com/adillpickles/AutoClipper/issues
AppUpdatesURL=https://github.com/adillpickles/AutoClipper/releases
AppMutex=Local\AutoClipper-Running
PrivilegesRequired=lowest
; Setup's RedirectionGuard (on by default since Inno Setup 6.7) carries over to the app that the
; finish page opens. Windows then blocks that app from the folder link uv makes for Python, so the
; first launch fails with "untrusted mount point (os error 448)". The guard protects setups that
; ask for admin rights; this one doesn't.
RedirectionGuard=no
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
; Windows 10 version 1809, the oldest one Microsoft still updates.
MinVersion=10.0.17763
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
WinVersionTooLowError=AutoClipper needs Windows 11, or Windows 10 version 1809 or newer. Update Windows, then run Setup again.
OnlyOnTheseArchitectures=AutoClipper needs 64-bit Windows, and this PC runs 32-bit Windows.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; Clear managed application files from an earlier version before unpacking the new payload so
; removed Python modules or web assets don't linger across upgrades. Keep .venv, Python/uv
; caches, and user data in %LOCALAPPDATA%\AutoClipper intact. Only in a folder AutoClipper owns.
Type: filesandordirs; Name: "{app}\app"; Check: OwnsInstallDir
Type: filesandordirs; Name: "{app}\runtime\uv"; Check: OwnsInstallDir
Type: filesandordirs; Name: "{app}\runtime\node"; Check: OwnsInstallDir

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
; into an empty folder or one AutoClipper already owns, so these folders are AutoClipper's, and
; InitializeUninstall stops before anything is removed if one of them leads somewhere else.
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
  AttrDirectory = $10;
  AttrReparsePoint = $400;
  ForeignFolderMessage = 'AutoClipper''s install folder already has other files. Move them out, then run Setup again.';
  RedirectedSetupMessage = 'Part of AutoClipper''s install folder links somewhere else, so Setup changed nothing. Remove the link, then try again.';
  RedirectedUninstallMessage = 'Part of AutoClipper''s install folder links somewhere else, so nothing was removed. Remove the link, then try again.';
  ForeignUninstallMessage = 'This folder doesn''t look like AutoClipper''s, so nothing was removed.';

function GetLongPathNameW(ShortPath: String; LongPath: String; Size: Cardinal): Cardinal;
  external 'GetLongPathNameW@kernel32.dll stdcall';

// The full, long form of a path (C:\Users\RUNNER~1\... becomes C:\Users\runneradmin\...),
// without a trailing separator, so the install location Windows has on record matches {app}
// whatever form /DIR= or the environment gave. A path that doesn't exist keeps its full form.
function LongPath(Path: String): String;
var
  Buffer: String;
  Len: Cardinal;
begin
  Result := RemoveBackslashUnlessRoot(ExpandFileName(Path));
  SetLength(Buffer, 1024);
  Len := GetLongPathNameW(Result, Buffer, 1024);
  if (Len > 0) and (Len < 1024) then
    Result := RemoveBackslashUnlessRoot(Copy(Buffer, 1, Len));
end;

// True when two paths name the same file or folder: long form, any case, no trailing separator.
function SamePath(A, B: String): Boolean;
begin
  Result := (A <> '') and (B <> '') and (CompareText(LongPath(A), LongPath(B)) = 0);
end;

// True when a folder holds nothing, or nothing but a folder called Name.
function HoldsOnly(Dir, Name: String): Boolean;
var
  Rec: TFindRec;
begin
  Result := True;
  if FindFirst(AddBackslash(Dir) + '*', Rec) then
  begin
    try
      repeat
        if (Rec.Name <> '.') and (Rec.Name <> '..') and ((CompareText(Rec.Name, Name) <> 0)
          or (Rec.Attributes and FILE_ATTRIBUTE_DIRECTORY = 0)) then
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

// True when a folder is new, empty, or holds nothing but the pages that uninstalling v0.1.0 could
// leave behind (their names were too long for it to delete).
function IsEmptyOrLeftover(Dir: String): Boolean;
begin
  Result := HoldsOnly(Dir, 'app')
    and HoldsOnly(Dir + '\app', 'web')
    and HoldsOnly(Dir + '\app\web', '.next')
    and HoldsOnly(Dir + '\app\web\.next', 'server')
    and HoldsOnly(Dir + '\app\web\.next\server', 'route-cache');
end;

// True when the install folder is new, empty or already AutoClipper's: it holds the marker
// this installer writes, or it is the folder of the AutoClipper install Windows has on record.
function OwnsInstallDir: Boolean;
var
  Dir, Recorded: String;
begin
  Dir := RemoveBackslash(ExpandConstant('{app}'));
  Result := FileExists(Dir + '\' + MarkerName) or IsEmptyOrLeftover(Dir);
  if (not Result) and RegQueryStringValue(HKA, UninstallKey, 'InstallLocation', Recorded) then
    Result := SamePath(Recorded, Dir) and FileExists(Dir + '\AutoClipper.exe');
end;

// True when Path is a junction or symlink. FindFirst without a wildcard describes the entry
// itself, so the link's own attributes are read, never its target's. Missing paths are fine.
function IsRedirected(Path: String): Boolean;
var
  Rec: TFindRec;
begin
  Result := False;
  if FindFirst(RemoveBackslash(Path), Rec) then
  begin
    try
      Result := (Rec.Attributes and AttrReparsePoint) <> 0;
    finally
      FindClose(Rec);
    end;
  end;
end;

// True when anything below Dir is a junction or symlink (it doesn't follow them).
function TreeHasRedirect(Dir: String): Boolean;
var
  Rec: TFindRec;
begin
  Result := False;
  if FindFirst(AddBackslash(Dir) + '*', Rec) then
  begin
    try
      repeat
        if (Rec.Name <> '.') and (Rec.Name <> '..') then
        begin
          if (Rec.Attributes and AttrReparsePoint) <> 0 then
            Result := True
          else if (Rec.Attributes and AttrDirectory) <> 0 then
            Result := TreeHasRedirect(AddBackslash(Dir) + Rec.Name);
        end;
      until Result or not FindNext(Rec);
    finally
      FindClose(Rec);
    end;
  end;
end;

// The folders Setup, Repair and uninstall delete or hand to uv. Parents come before children,
// so every component of each path is checked. The payload folders (app, runtime\uv,
// runtime\node) are also checked all the way down, because uninstall deletes their files one by
// one from its log. Returns the first redirected path ('.' for the folder itself), or ''.
function FindRedirectedPath(Dir: String): String;
var
  Paths: TArrayOfString;
  I: Integer;
begin
  Result := '';
  Dir := RemoveBackslash(Dir);
  if IsRedirected(Dir) then
  begin
    Result := '.';
    Exit;
  end;
  SetArrayLength(Paths, 7);
  Paths[0] := 'app';
  Paths[1] := 'runtime';
  Paths[2] := 'runtime\uv';
  Paths[3] := 'runtime\node';
  Paths[4] := 'runtime\python';
  Paths[5] := 'runtime\uv-cache';
  Paths[6] := '.venv';
  for I := 0 to GetArrayLength(Paths) - 1 do
    if IsRedirected(Dir + '\' + Paths[I]) then
    begin
      Result := Paths[I];
      Exit;
    end;
  for I := 0 to 3 do
    if (I <> 1) and TreeHasRedirect(Dir + '\' + Paths[I]) then
    begin
      Result := Paths[I] + '\...';
      Exit;
    end;
end;

// Refuse a folder that already holds someone else's files, or one where a managed folder leads
// somewhere else, before anything is deleted or copied. A silent install exits with code 7
// (Inno's code for this step) and leaves everything as it was.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Redirected: String;
begin
  Result := '';
  if not OwnsInstallDir then
    Result := ForeignFolderMessage
  else
  begin
    Redirected := FindRedirectedPath(ExpandConstant('{app}'));
    if Redirected <> '' then
    begin
      Log('Refusing: ' + Redirected + ' in the install folder is a junction or symlink.');
      Result := RedirectedSetupMessage;
    end;
  end;
end;

// Uninstall runs the same checks first, before it replays its file log or deletes any folder.
function InitializeUninstall(): Boolean;
var
  Redirected: String;
begin
  Result := True;
  if not OwnsInstallDir then
  begin
    Log('Uninstall refused: the folder has no AutoClipper marker.');
    SuppressibleMsgBox(ForeignUninstallMessage, mbError, MB_OK, IDOK);
    Result := False;
    Exit;
  end;
  Redirected := FindRedirectedPath(ExpandConstant('{app}'));
  if Redirected <> '' then
  begin
    Log('Uninstall refused: ' + Redirected + ' in the install folder is a junction or symlink.');
    SuppressibleMsgBox(RedirectedUninstallMessage, mbError, MB_OK, IDOK);
    Result := False;
  end;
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

// [UninstallDelete] stops at paths over 260 characters, which a long user name or a saved page's
// name can reach. The \\?\ form has no such limit. InitializeUninstall already made sure that none
// of these folders lead somewhere else.
procedure DeleteWhatIsLeft;
var
  Dir: String;
begin
  Dir := RemoveBackslash(ExpandConstant('{app}'));
  DelTree('\\?\' + Dir + '\.venv', True, True, True);
  DelTree('\\?\' + Dir + '\runtime', True, True, True);
  DelTree('\\?\' + Dir + '\app', True, True, True);
  RemoveDir(Dir);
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
    DeleteWhatIsLeft;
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
