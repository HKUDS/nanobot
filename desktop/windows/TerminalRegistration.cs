namespace Nanobot.DesktopAgent;

internal sealed class TerminalRegistration(string installDirectory)
{
    // Exact v1 launcher contents used to recognize commands from older builds.
    private const string LegacyContent = "@echo off\r\nrem nanobot-desktop terminal launcher v1\r\n"
        + "if not exist \"%~dp0..\\NanobotTray.exe\" (\r\n"
        + "  echo Nanobot Desktop moved or was removed. Set up its terminal command again. 1>&2\r\n"
        + "  exit /b 3\r\n)\r\n"
        + "\"%~dp0..\\NanobotTray.exe\" --terminal %*\r\nexit /b %errorlevel%\r\n";
    private string DirectoryPath => Path.Combine(installDirectory, "commands");
    private string CommandPath => Path.Combine(DirectoryPath, "nanobot.cmd");
    private string ReceiptPath => Path.Combine(DirectoryPath, "desktop-command-v1.receipt");
    public bool HasLegacyReceipt => File.Exists(ReceiptPath);

    public bool Remove()
    {
        if (!Directory.Exists(DirectoryPath)) return false;
        if (IsLink(DirectoryPath) || IsLink(ReceiptPath) || IsLink(CommandPath))
            throw new IOException("The terminal command was replaced; it was left unchanged.");
        if (!HasLegacyReceipt) return false;
        if (File.ReadAllText(ReceiptPath) != LegacyContent
            || (File.Exists(CommandPath) && File.ReadAllText(CommandPath) != LegacyContent))
            throw new IOException("The terminal command was edited; it was left unchanged.");
        if (File.Exists(CommandPath)) File.Delete(CommandPath);
        File.Delete(ReceiptPath);
        if (!Directory.EnumerateFileSystemEntries(DirectoryPath).Any()) Directory.Delete(DirectoryPath);
        return true;
    }

    private static bool IsLink(string path) => new FileInfo(path).LinkTarget is not null;
}
