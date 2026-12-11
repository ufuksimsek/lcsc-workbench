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

function ActivePlacementTarget: String;
var
    Workspace: IWorkspace;
    Focused: IDocument;
    Kind, Ext: String;
    Schematic: ISch_Document;
    Board: IPCB_Board;
begin
    Result := '';
    Workspace := GetWorkspace;
    if Workspace <> nil then
    begin
        Focused := Workspace.DM_FocusedDocument;
        if Focused <> nil then
        begin
            Kind := UpperCase(Focused.DM_DocumentKind);
            Ext := UpperCase(ExtractFileExt(Focused.DM_FullPath));
            if (Kind = 'SCH') and (Ext <> '.SCHLIB') then
            begin
                if (SchServer <> nil) and (SchServer.GetCurrentSchDocument <> nil) and
                   (SchServer.GetCurrentSchDocument.ObjectID <> eSchLib) then
                    Result := 'SCH';
                Exit;
            end;
            if (Kind = 'PCB') and (Ext <> '.PCBLIB') then
            begin
                if (PCBServer <> nil) and (PCBServer.GetCurrentPCBBoard <> nil) then
                    Result := 'PCB';
                Exit;
            end;
            Exit;
        end;
    end;
    Schematic := nil;
    if SchServer <> nil then Schematic := SchServer.GetCurrentSchDocument;
    if (Schematic <> nil) and (Schematic.ObjectID <> eSchLib) then
    begin
        Result := 'SCH';
        Exit;
    end;
    Board := nil;
    if PCBServer <> nil then Board := PCBServer.GetCurrentPCBBoard;
    if Board <> nil then Result := 'PCB';
end;

function FirstPcbFootprint(Manager: IIntegratedLibraryManager; const LibraryFile, Symbol: String): String;
begin
    Result := '';
    if Manager = nil then Exit;
    if Manager.ModelCount(Symbol, LibraryFile, 'PCBLIB') > 0 then
        Result := Manager.ModelName(Symbol, LibraryFile, 'PCBLIB', 0);
end;

function PlaceFootprintOnPcb(const LibraryFile, Symbol, Footprint, FastPcbLib, Designator, AckFile, AckText: String): String;
var
    Board: IPCB_Board;
    LibComp: IPCB_LibComponent;
    Comp: IPCB_Component;
    Iter: IPCB_GroupIterator;
    Prim, Clone: IPCB_Primitive;
    PcbLibPath, DesText: String;
begin
    Result := 'Open and select a PcbDoc in Altium to place this footprint.';
    if PCBServer = nil then Exit;
    Board := PCBServer.GetCurrentPCBBoard;
    if Board = nil then Exit;

    PcbLibPath := FastPcbLib;
    if (PcbLibPath = '') or not FileExists(PcbLibPath) then
        PcbLibPath := WorkspaceRoot + 'Library\LCSC.PcbLib';
    if not FileExists(PcbLibPath) then
    begin
        Result := 'Could not find the Workbench PCB footprint library.';
        Exit;
    end;

    LibComp := PCBServer.LoadCompFromLibrary(Footprint, PcbLibPath);
    if LibComp = nil then
    begin
        Result := 'Could not load footprint ' + Footprint + ' from library.';
        Exit;
    end;

    DesText := Trim(Designator);
    if DesText = '' then DesText := 'U?';

    Board.SelectedObjects_Clear;
    PCBServer.PreProcess;
    try
        Comp := PCBServer.PCBObjectFactory(eComponentObject, eNoDimension, eCreate_Default);
        if Comp = nil then
        begin
            Result := 'Could not allocate PCB component object.';
            Exit;
        end;

        Comp.SetState_Board(Board);
        Comp.SetState_Layer(eTopLayer);
        Comp.SetState_XLocation(LibComp.GetState_XLocation);
        Comp.SetState_YLocation(LibComp.GetState_YLocation);
        Comp.SetState_Pattern(Footprint);
        Comp.SetState_SourceDesignator(DesText);
        Comp.SetState_SourceLibReference(Symbol);
        Comp.SetState_SourceCompDesignItemID(Symbol);
        Comp.SetState_SourceComponentLibrary(LibraryFile);
        Comp.SetState_SourceFootprintLibrary(LibraryFile);
        if LibComp.GetState_Description <> '' then
            Comp.SetState_FootprintDescription(LibComp.GetState_Description);
        Comp.SetState_NameOn(True);
        Comp.SetState_CommentOn(False);
        if Comp.Name <> nil then
        begin
            Comp.Name.Text := DesText;
            Comp.Name.Size := MilsToCoord(32);
            Comp.Name.Width := MilsToCoord(6);
        end;
        if Comp.Comment <> nil then
        begin
            Comp.Comment.Text := Symbol;
            Comp.Comment.Size := MilsToCoord(32);
            Comp.Comment.Width := MilsToCoord(6);
        end;

        Iter := LibComp.GroupIterator_Create;
        try
            Prim := Iter.FirstPCBObject;
            while Prim <> nil do
            begin
                Clone := Prim.Replicate;
                if Clone <> nil then
                    Comp.AddPCBObject(Clone);
                Prim := Iter.NextPCBObject;
            end;
        finally
            LibComp.GroupIterator_Destroy(Iter);
        end;

        Comp.MoveToXY(Board.XOrigin, Board.YOrigin);
        Comp.SetState_XSizeYSize;
        Board.AddPCBObject(Comp);
        Comp.AutoPosition_NameComment;
        PCBServer.SendMessageToRobots(Board.I_ObjectAddress, c_Broadcast, PCBM_BoardRegisteration, Comp.I_ObjectAddress);
    finally
        PCBServer.PostProcess;
    end;

    Board.SelectedObjects_Add(Comp);
    Comp.SetState_Selected(True);
    Board.ViewManager_FullUpdate;
    Board.GraphicallyInvalidate;

    { Acknowledge before starting interactive cursor placement so the panel unblocks immediately. }
    if AckFile <> '' then Reply(AckFile, AckText);
    ResetParameters;
    AddStringParameter('RepositionSelected', 'True');
    RunProcess('PCB:PlaceComponent');
    Result := 'OK';
end;

procedure ApplyWorkbenchLibrary;
var
    Request: TMemIniFile;
    LibraryFile, RetireFile, StatusFile, Symbol, StatusText, Target, Footprint, FastPcbLib, Designator: String;
    Count, Reload, Place: Integer;
    Manager: IIntegratedLibraryManager;
begin
    if not FileExists(QueueFolder + 'compile.control') then Exit;
    Request := TMemIniFile.Create(QueueFolder + 'compile.control');
    try
        StatusFile := Request.ReadString('Publish', 'Status', '');
        LibraryFile := Request.ReadString('Publish', 'Library', '');
        RetireFile := Request.ReadString('Publish', 'Retire', '');
        Symbol := Request.ReadString('Publish', 'Symbol', '');
        Footprint := Request.ReadString('Publish', 'Footprint', '');
        FastPcbLib := Request.ReadString('Publish', 'FastPcbLib', '');
        Designator := Request.ReadString('Publish', 'Designator', '');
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
        Target := ActivePlacementTarget;
        if Target = '' then
        begin
            Reply(StatusFile, 'OK|PLACE_ERR:Open and select a SchDoc or PcbDoc in Altium to place this part.');
            Exit;
        end;
        if Target = 'PCB' then
        begin
            if Footprint = '' then
            begin
                Manager := IntegratedLibraryManager;
                Footprint := FirstPcbFootprint(Manager, LibraryFile, Symbol);
            end;
            if Footprint = '' then
            begin
                Reply(StatusFile, 'OK|PLACE_ERR:This part has no PCB footprint in the Workbench library.');
                Exit;
            end;
            try
                StatusText := PlaceFootprintOnPcb(LibraryFile, Symbol, Footprint, FastPcbLib, Designator, StatusFile, 'OK|PLACED');
            except
                StatusText := 'Altium could not place this footprint on the active PCB.';
            end;
            if StatusText <> 'OK' then Reply(StatusFile, 'OK|PLACE_ERR:' + StatusText);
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

function StartPlacement(const LibraryFile, Symbol, RequestedFootprint, FastPcbLib, Designator, StatusFile: String): String;
var
    Target, Footprint: String;
    Manager: IIntegratedLibraryManager;
begin
    Result := 'Open and select a SchDoc or PcbDoc in Altium to place this part.';
    Target := ActivePlacementTarget;
    if Target = '' then Exit;

    if Target = 'PCB' then
    begin
        Footprint := RequestedFootprint;
        if Footprint = '' then
        begin
            Result := ApplyLibrary(LibraryFile, '', '', -1, False);
            if Result <> 'OK' then Exit;
            Manager := IntegratedLibraryManager;
            Footprint := FirstPcbFootprint(Manager, LibraryFile, Symbol);
        end;
        if Footprint = '' then
        begin
            Result := 'The selected part has no PCB footprint in the Workbench library.';
            Exit;
        end;
        Result := PlaceFootprintOnPcb(LibraryFile, Symbol, Footprint, FastPcbLib, Designator, StatusFile + '.active', 'ACTIVE');
        Exit;
    end;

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
    LibraryFile, StatusFile, Symbol, Footprint, FastPcbLib, Designator, StatusText: String;
begin
    if not FileExists(QueueFolder + 'place.control') then Exit;
    Request := TMemIniFile.Create(QueueFolder + 'place.control');
    try
        StatusFile := Request.ReadString('Place', 'Status', '');
        LibraryFile := Request.ReadString('Place', 'Library', '');
        Symbol := Request.ReadString('Place', 'Symbol', '');
        Footprint := Request.ReadString('Place', 'Footprint', '');
        FastPcbLib := Request.ReadString('Place', 'FastPcbLib', '');
        Designator := Request.ReadString('Place', 'Designator', '');
    finally
        Request.Free;
    end;
    if not IsInside(StatusFile, QueueFolder) or
        (Pos('place-', ExtractFileName(StatusFile)) <> 1) or
        (ExtractFileExt(StatusFile) <> '.status') then Exit;
    try
        StatusText := StartPlacement(LibraryFile, Symbol, Footprint, FastPcbLib, Designator, StatusFile);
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
