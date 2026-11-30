using System.Runtime.InteropServices;
using DXP;

namespace CSharpPlugin;

public interface IPluginFactory
{
    object InvokePluginFactory(IClient client);
}

[ClassInterface(ClassInterfaceType.AutoDispatch)]
public class PluginFactory : IPluginFactory
{
    public object InvokePluginFactory(IClient client) => new PluginServerModule(client);
}

[ClassInterface(ClassInterfaceType.AutoDispatch)]
public class PluginServerModule : ServerModule
{
    private const string PanelName = "LCSCWorkbench";
    private readonly WorkbenchForm form;
    private readonly ServerPanelView panel;

    public PluginServerModule(IClient client) : base(client, "LCSCWorkbenchPanel")
    {
        form = new WorkbenchForm();
        panel = new WorkbenchView(form);
        AddServerView(panel);
        client.AddServerView(panel);
    }

    protected override void InitializeCommands()
    {
        ((CommandLauncher)CommandLauncher).RegisterCommand("ShowPanel", ShowPanel, GetState);
    }

    protected override IServerDocument NewDocumentInstance(string kind, string fileName) => null!;

    private void ShowPanel(IServerDocumentView view, ref string parameters)
    {
        var manager = DXP.GlobalVars.GUIManager;
        manager.SetPanelVisibleInCurrentForm(PanelName, true);
        manager.SetPanelActiveInCurrentForm(PanelName);
        form.Initialize();
    }

    private static void GetState(IServerDocumentView view, ref string parameters, ref bool enabled,
        ref bool isChecked, ref bool visible, ref string caption, ref string image)
    {
        enabled = visible = true;
    }

    private sealed class WorkbenchView(ServerPanelForm form)
        : ServerPanelView(form, PanelName, "LCSC Workbench");
}
