{ Workbench's host-side library operations for Altium Designer. }
const
    WorkspaceRoot = '@@WORKBENCH_ROOT@@';
    QueueFolder = WorkspaceRoot + 'ipc\intlib-queue\';
    BuildsFolder = WorkspaceRoot + 'Library\.intlib-builds\';
    PublishedFolder = WorkspaceRoot + 'Library\PublishedIntLib';

function IsInside(const FileName, Folder: String): Boolean;
begin
    Result := False;
    if FileName = '' then Exit;
    Result := Pos(UpperCase(Folder), UpperCase(ExpandFileName(FileName))) = 1;
end;

function IsPublishedLibrary(const FileName: String): Boolean;
var
    Preferences: TMemIniFile;
    Directory, RevisionFolder: String;
begin
    Result := False;
    if UpperCase(ExtractFileName(FileName)) <> 'LCSC.INTLIB' then Exit;
    Directory := PublishedFolder;
    if FileExists(WorkspaceRoot + '..\library-settings.ini') then
    begin
        Preferences := TMemIniFile.Create(WorkspaceRoot + '..\library-settings.ini');
        try
            Directory := Preferences.ReadString('Library', 'publications', PublishedFolder);
        finally
            Preferences.Free;
        end;
    end;
    RevisionFolder := ExtractFilePath(ExpandFileName(FileName));
    RevisionFolder := Copy(RevisionFolder, 1, Length(RevisionFolder) - 1);
    Result := UpperCase(ExtractFilePath(RevisionFolder)) = UpperCase(ExpandFileName(Directory) + '\');
end;

procedure Reply(const FileName, StatusText: String);
var
    Lines: TStringList;
begin
    Lines := TStringList.Create;
    try
        Lines.Add(StatusText);
        Lines.SaveToFile(FileName + '.writing');
        if not RenameFile(FileName + '.writing', FileName) then DeleteFile(FileName + '.writing');
    finally
        Lines.Free;
    end;
end;

function HasLibrary(Manager: IIntegratedLibraryManager; const FileName: String): Boolean;
var
    Index: Integer;
begin
    Result := False;
    for Index := 0 to Manager.InstalledLibraryCount - 1 do
        if UpperCase(Manager.InstalledLibraryPath(Index)) = UpperCase(FileName) then
        begin
            Result := True;
            Exit;
        end;
end;

function HasSymbol(Manager: IIntegratedLibraryManager; const FileName, Symbol: String): Boolean;
var
    Index: Integer;
begin
    Result := False;
    for Index := 0 to Manager.GetComponentCount(FileName) - 1 do
        if UpperCase(Manager.GetComponentName(FileName, Index)) = UpperCase(Symbol) then
        begin
            Result := True;
            Exit;
        end;
end;

function CompileLibrary(const ProjectFile: String): String;
var
    Workspace: IWorkspace;
    PreviousDocument: IDocument;
    PreviousView: IServerDocument;
    Project: IProject;
    OutputFile: String;
begin
    Result := 'Altium could not open the staged library project.';
    Workspace := GetWorkspace;
    if Workspace = nil then Exit;
    PreviousDocument := Workspace.DM_FocusedDocument;
    PreviousView := nil;
    if (PreviousDocument <> nil) and (Client <> nil) then
        PreviousView := Client.GetDocumentByPath(PreviousDocument.DM_FullPath);
    OutputFile := ExtractFilePath(ProjectFile) + 'Project Outputs for LCSC\LCSC.IntLib';
    if FileExists(OutputFile) then DeleteFile(OutputFile);
    Project := Workspace.DM_OpenProject(ProjectFile, True);
    if Project = nil then Exit;
    try
        Result := 'Altium could not compile the staged library project.';
        if Project.DM_Compile or FileExists(OutputFile) then Result := 'OK';
    finally
        Workspace.DM_CloseProject(ProjectFile);
        if PreviousView <> nil then Client.ShowDocument(PreviousView);
    end;
end;

procedure CompileWorkbenchLibrary;
var
    Request: TMemIniFile;
    ProjectFile, StatusFile, StatusText: String;
    CheckEditors: Integer;
begin
    if not FileExists(QueueFolder + 'compile.control') then Exit;
    Request := TMemIniFile.Create(QueueFolder + 'compile.control');
    try
        ProjectFile := Request.ReadString('Compile', 'Project', '');
        StatusFile := Request.ReadString('Compile', 'Status', '');
        CheckEditors := Request.ReadInteger('Compile', 'CheckSourceEditors', 0);
    finally
        Request.Free;
    end;
    if not IsInside(StatusFile, BuildsFolder) then Exit;
    if (CheckEditors = 1) and (Client <> nil) then
        if (Client.GetDocumentByPath(WorkspaceRoot + 'Library\LCSC.SchLib') <> nil) or
           (Client.GetDocumentByPath(WorkspaceRoot + 'Library\LCSC.PcbLib') <> nil) then
        begin
            Reply(StatusFile, 'Save and close the LCSC.SchLib and LCSC.PcbLib editor tabs before adding a part.');
            Exit;
        end;
    StatusText := 'Invalid Workbench staging project.';
    if IsInside(ProjectFile, BuildsFolder) and FileExists(ProjectFile) and
        (UpperCase(ExtractFileName(ProjectFile)) = 'LCSC.LIBPKG') and
        (UpperCase(StatusFile) = UpperCase(ExtractFilePath(ProjectFile) + 'compile.status')) then
    begin
        try
            StatusText := CompileLibrary(ProjectFile);
        except
            StatusText := 'Altium could not finish compiling the Workbench library.';
        end;
    end;
    Reply(StatusFile, StatusText);
end;

function ApplyLibrary(const LibraryFile, RetireFile, ExpectedSymbol: String; ExpectedCount: Integer; Reload: Boolean): String;
var
    Manager: IIntegratedLibraryManager;
begin
    Result := 'Invalid Workbench library path.';
    if not IsPublishedLibrary(LibraryFile) or not FileExists(LibraryFile) then Exit;
    if (RetireFile <> '') and
       (not IsPublishedLibrary(RetireFile) or (UpperCase(RetireFile) = UpperCase(LibraryFile))) then Exit;

    Result := 'Altium could not register the Workbench library.';
    Manager := IntegratedLibraryManager;
    if Manager = nil then Exit;
    if Reload and HasLibrary(Manager, LibraryFile) then
    begin
        Manager.UninstallLibrary(LibraryFile);
        if HasLibrary(Manager, LibraryFile) then
        begin
            Result := 'Altium could not unload the previous Workbench library revision.';
            Exit;
        end;
    end;
    if not HasLibrary(Manager, LibraryFile) then Manager.InstallLibrary(LibraryFile);
    if not HasLibrary(Manager, LibraryFile) then Exit;

    if ExpectedCount >= 0 then
    begin
        ResetParameters;
        AddStringParameter('Library', LibraryFile);
        RunProcess('IntegratedLibrary:RefreshInstalledLibraries');
        if Manager.GetComponentCount(LibraryFile) <> ExpectedCount then
        begin
            Result := 'Altium did not load the expected Workbench library revision.';
            Exit;
        end;
        if (ExpectedSymbol <> '') and not HasSymbol(Manager, LibraryFile, ExpectedSymbol) then
        begin
            Result := 'Altium did not load the expected schematic symbol.';
            Exit;
        end;
    end;

    if RetireFile <> '' then
    begin
        if HasLibrary(Manager, RetireFile) then Manager.UninstallLibrary(RetireFile);
        if HasLibrary(Manager, RetireFile) then
        begin
            Result := 'Altium could not retire the previous Workbench library registration.';
            Exit;
        end;
    end;
    Result := 'OK';
end;

procedure ApplyWorkbenchLibrary;
var
    Request: TMemIniFile;
    LibraryFile, RetireFile, StatusFile, Symbol, StatusText: String;
    Count, Reload, Place: Integer;
    Schematic: ISch_Document;
begin
    if not FileExists(QueueFolder + 'compile.control') then Exit;
    Request := TMemIniFile.Create(QueueFolder + 'compile.control');
    try
        StatusFile := Request.ReadString('Publish', 'Status', '');
        LibraryFile := Request.ReadString('Publish', 'Library', '');
        RetireFile := Request.ReadString('Publish', 'Retire', '');
        Symbol := Request.ReadString('Publish', 'Symbol', '');
        Count := Request.ReadInteger('Publish', 'Count', -1);
        Reload := Request.ReadInteger('Publish', 'Reload', 0);
        Place := Request.ReadInteger('Publish', 'Place', 0);
    finally
        Request.Free;
    end;
    if not IsInside(StatusFile, BuildsFolder) then Exit;
    try
        StatusText := ApplyLibrary(LibraryFile, RetireFile, Symbol, Count, Reload = 1);
    except
        StatusText := 'Altium could not update the Workbench library registration.';
    end;
    if (StatusText = 'OK') and (Place = 1) and (Symbol <> '') then
    begin
        Schematic := nil;
        if SchServer <> nil then Schematic := SchServer.GetCurrentSchDocument;
        if (Schematic = nil) or (Schematic.ObjectID = eSchLib) then
        begin
            Reply(StatusFile, 'OK|PLACE_ERR:Open and select a SchDoc in Altium to place this part.');
            Exit;
        end;
        ResetParameters;
        AddStringParameter('Library', LibraryFile);
        AddStringParameter('LibReference', Symbol);
        Reply(StatusFile, 'OK|PLACED');
        RunProcess('IntegratedLibrary:PlaceLibraryComponent');
        Exit;
    end;
    Reply(StatusFile, StatusText);
end;

function StartPlacement(const LibraryFile, Symbol, StatusFile: String): String;
var
    Schematic: ISch_Document;
    Manager: IIntegratedLibraryManager;
begin
    Result := 'Open and select a SchDoc in Altium to place this part.';
    if SchServer = nil then Exit;
    Schematic := SchServer.GetCurrentSchDocument;
    if Schematic = nil then Exit;
    if Schematic.ObjectID = eSchLib then Exit;

    Result := ApplyLibrary(LibraryFile, '', '', -1, False);
    if Result <> 'OK' then Exit;
    Manager := IntegratedLibraryManager;
    if not HasSymbol(Manager, LibraryFile, Symbol) then
    begin
        Result := 'The selected symbol is missing from the Workbench library.';
        Exit;
    end;

    ResetParameters;
    AddStringParameter('Library', LibraryFile);
    AddStringParameter('LibReference', Symbol);
    Reply(StatusFile + '.active', 'ACTIVE');
    RunProcess('IntegratedLibrary:PlaceLibraryComponent');
end;

procedure PlaceWorkbenchPart;
var
    Request: TMemIniFile;
    LibraryFile, StatusFile, Symbol, StatusText: String;
begin
    if not FileExists(QueueFolder + 'place.control') then Exit;
    Request := TMemIniFile.Create(QueueFolder + 'place.control');
    try
        StatusFile := Request.ReadString('Place', 'Status', '');
        LibraryFile := Request.ReadString('Place', 'Library', '');
        Symbol := Request.ReadString('Place', 'Symbol', '');
    finally
        Request.Free;
    end;
    if not IsInside(StatusFile, QueueFolder) or
        (Pos('place-', ExtractFileName(StatusFile)) <> 1) or
        (ExtractFileExt(StatusFile) <> '.status') then Exit;
    try
        StatusText := StartPlacement(LibraryFile, Symbol, StatusFile);
    except
        StatusText := 'Altium could not start interactive placement.';
    end;
    { Placement can still be running after the caller receives the cursor acknowledgement. }
    if not FileExists(QueueFolder + 'place.control') then Exit;
    Request := TMemIniFile.Create(QueueFolder + 'place.control');
    try
        if Request.ReadString('Place', 'Status', '') = StatusFile then Reply(StatusFile, StatusText);
    finally
        Request.Free;
    end;
end;
