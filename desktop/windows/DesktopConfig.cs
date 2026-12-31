using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Nanobot.DesktopAgent;

internal static class DesktopConfig
{
    // Only a genuinely absent file is eligible for onboarding.
    public static bool Exists(string path)
    {
        FileAttributes attributes;
        try { attributes = File.GetAttributes(path); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }

        if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory | FileAttributes.Device)) != 0
            || (OperatingSystem.IsWindows() && !IsUnshared(path)))
            throw new InvalidOperationException("Desktop configuration must be a regular, unshared file.");
        return true;
    }

    public static string ForGateway()
    {
        var path = AppPaths.ConfigPath;
        return Exists(path) ? path : throw new InvalidOperationException("The desktop gateway configuration is missing.");
    }

    // NTFS hard links are regular files, not reparse points.
    private static bool IsUnshared(string path)
    {
        using var handle = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        const int fileStandardInfo = 1;
        return GetFileInformationByHandleEx(handle, fileStandardInfo, out var info, Marshal.SizeOf<FileStandardInfo>())
            && info.NumberOfLinks == 1;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileStandardInfo
    {
        public long AllocationSize, EndOfFile;
        public uint NumberOfLinks;
        public byte DeletePending, Directory;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass,
        out FileStandardInfo info, int size);
}
