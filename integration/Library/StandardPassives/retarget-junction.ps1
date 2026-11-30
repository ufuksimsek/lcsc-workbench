param(
    [Parameter(Mandatory = $true)][string] $Junction,
    [Parameter(Mandatory = $true)][string] $Target
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class IntLibJunction
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint sharing,
        IntPtr security, uint mode, uint attributes, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeviceIoControl(SafeFileHandle handle, uint code, byte[] input,
        int size, IntPtr output, int outputSize, out int bytes, IntPtr overlapped);

    public static void Retarget(string junction, string target)
    {
        const uint genericWrite = 0x40000000;
        const uint backupSemanticsAndOpenReparsePoint = 0x02200000;
        const uint setReparsePoint = 0x000900A4;
        const uint mountPointTag = 0xA0000003;
        string absolute = Path.GetFullPath(target);
        byte[] substitute = Encoding.Unicode.GetBytes(@"\??\" + absolute);
        byte[] display = Encoding.Unicode.GetBytes(absolute);
        var buffer = new MemoryStream();
        using (var data = new BinaryWriter(buffer))
        {
            data.Write(mountPointTag);
            data.Write(checked((ushort)(12 + substitute.Length + display.Length)));
            data.Write((ushort)0);
            data.Write((ushort)0);
            data.Write(checked((ushort)substitute.Length));
            data.Write(checked((ushort)(substitute.Length + 2)));
            data.Write(checked((ushort)display.Length));
            data.Write(substitute);
            data.Write((ushort)0);
            data.Write(display);
            data.Write((ushort)0);
            byte[] bytes = buffer.ToArray();
            using (SafeFileHandle handle = CreateFile(junction, genericWrite, 7, IntPtr.Zero, 3,
                backupSemanticsAndOpenReparsePoint, IntPtr.Zero))
            {
                int written;
                if (handle.IsInvalid || !DeviceIoControl(handle, setReparsePoint, bytes, bytes.Length,
                    IntPtr.Zero, 0, out written, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        }
    }
}
'@

$link = Get-Item -LiteralPath $Junction -Force
if ($link.LinkType -ne 'Junction') { throw 'The library path is not a directory junction.' }
if (-not [IO.Directory]::Exists($Target)) { throw 'The library revision directory does not exist.' }
[IntLibJunction]::Retarget($link.FullName, $Target)
