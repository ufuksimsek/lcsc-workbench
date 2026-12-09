using System;
using System.Linq;
using System.Windows.Forms;

namespace LCSCWorkbenchSetup;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        bool uninstallMode = args.Any(a =>
            string.Equals(a, "--uninstall", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(a, "/uninstall", StringComparison.OrdinalIgnoreCase));
        Application.Run(new SetupForm(uninstallMode));
    }
}
