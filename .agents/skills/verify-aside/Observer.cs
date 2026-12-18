// Built in the temporary fixture by the inbox 64-bit .NET Framework compiler.
// No Aside code, product handles or elevated access are used for observations.
using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

static class Observer {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Entry {
        public uint Size, Usage;
        public int Id;
        public UIntPtr Heap;
        public uint Module, Threads;
        public int Parent, Priority, Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Image;
    }
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32", SetLastError = true)] static extern bool Process32FirstW(IntPtr h, ref Entry e);
    [DllImport("kernel32", SetLastError = true)] static extern bool Process32NextW(IntPtr h, ref Entry e);
    [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(uint rights, bool inherit, int pid);
    [DllImport("kernel32", SetLastError = true)] static extern bool GetProcessTimes(IntPtr h, out long created, out long end, out long kernel, out long user);
    [DllImport("kernel32", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint status);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32")] static extern int GetCurrentProcessId();
    [DllImport("advapi32", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int length, out int needed);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFile(string path, uint rights, uint share, IntPtr security,
                                    uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32")] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport("advapi32")] static extern uint GetSecurityInfo(IntPtr h, int kind, int flags,
        IntPtr owner, IntPtr group, out IntPtr acl, IntPtr sacl, out IntPtr sd);
    [DllImport("advapi32")] static extern int GetSecurityDescriptorLength(IntPtr sd);
    [DllImport("kernel32")] static extern IntPtr LocalFree(IntPtr p);
    [DllImport("iphlpapi")] static extern uint GetExtendedTcpTable(IntPtr table, ref int size,
        bool sort, int family, int tableClass, int reserved);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint rights);
    [DllImport("user32")] static extern bool CloseDesktop(IntPtr desktop);
    delegate void EventProc(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint when);
    [DllImport("user32")] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr dll,
        EventProc callback, uint pid, uint thread, uint flags);
    [DllImport("user32")] static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("user32")] static extern bool PeekMessage(IntPtr buffer, IntPtr hwnd, uint first, uint last, uint flags);
    static bool consoleSeen;
    static void OnEvent(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint when) {
        if (obj != 0 || child != 0 || hwnd == IntPtr.Zero) return;
        var name = new StringBuilder(256);
        GetClassName(hwnd, name, name.Capacity);
        if (evt == 0x8002) {
            if (name.ToString() == "ConsoleWindowClass" || name.ToString() == "CASCADIA_HOSTING_WINDOW_CLASS")
                consoleSeen = true;
            return;
        }
        int pid;
        GetWindowThreadProcessId(hwnd, out pid);
        Console.WriteLine("event {0} {1} {2} {3}", when, evt, pid, hwnd.ToInt64());
    }

    static void Events() {
        var me = new WindowsPrincipal(WindowsIdentity.GetCurrent());
        if (me.IsInRole(WindowsBuiltInRole.Administrator) || Process.GetCurrentProcess().SessionId == 0)
            throw new Exception("Use a non-elevated interactive test desktop.");
        EventProc callback = OnEvent;
        var hooks = new [] {
            SetWinEventHook(3, 3, IntPtr.Zero, callback, 0, 0, 2),
            SetWinEventHook(0x16, 0x17, IntPtr.Zero, callback, 0, 0, 2),
            SetWinEventHook(0x8002, 0x8002, IntPtr.Zero, callback, 0, 0, 2)
        };
        if (Array.IndexOf(hooks, IntPtr.Zero) >= 0) throw new Exception("Desktop event hook unavailable.");
        IntPtr buffer = Marshal.AllocHGlobal(128);
        try {
            var eof = System.Threading.Tasks.Task.Factory.StartNew(() => Console.ReadLine());
            Console.WriteLine("ready");
            while (!eof.IsCompleted) {
                while (PeekMessage(buffer, IntPtr.Zero, 0, 0, 1)) {}
                System.Threading.Thread.Sleep(5);
            }
        } finally {
            Marshal.FreeHGlobal(buffer);
            foreach (IntPtr hook in hooks) UnhookWinEvent(hook);
            GC.KeepAlive(callback);
        }
        if (consoleSeen) throw new Exception("A console became visible on the test desktop.");
    }

    // Only the read-only liveness check may consult the process table. Validate
    // the x64 SYSTEM_PROCESS_INFORMATION layout against our own open handle.
    [DllImport("ntdll")] static extern int NtQuerySystemInformation(int kind, byte[] data, int size, out int used);

    static long SnapshotBirth(int pid) {
        int self = GetCurrentProcessId();
        int used;
        for (int size = 1 << 20; size <= 64 << 20; size *= 2) {
            var data = new byte[size];
            int status = NtQuerySystemInformation(5, data, size, out used);
            if (status == unchecked((int)0xc0000004)) continue; // STATUS_INFO_LENGTH_MISMATCH
            if (status != 0 || used > size) throw new Exception("Process table unavailable: " + status);
            long own = 0, found = 0;
            for (int offset = 0; ; ) {
                if (used - offset < 88) throw new Exception("Truncated process table.");
                long id = BitConverter.ToInt64(data, offset + 80);
                if (id == self || id == pid) {
                    long birth = BitConverter.ToInt64(data, offset + 32);
                    if (birth <= 0 || (id == self && own != 0) || (id == pid && found != 0))
                        throw new Exception("Ambiguous process table entry: " + id);
                    if (id == self) own = birth;
                    if (id == pid) found = birth;
                }
                int next = BitConverter.ToInt32(data, offset);
                if (next == 0) break;
                if (next < 88 || next > used - offset) throw new Exception("Invalid process table offset.");
                offset += next;
            }
            if (own <= 0 || own != Identity(self, null)) throw new Exception("Unverified process table layout.");
            return found;
        }
        throw new Exception("Process table exceeded the sampling limit.");
    }

    static long Identity(int pid, string expected, long tracked = 0) {
        IntPtr h = OpenProcess((uint)(0x101000 | (expected == null ? 0 : 1)), false, pid);
        if (h == IntPtr.Zero) {
            int error = Marshal.GetLastWin32Error();
            if (error == 87) return 0;
            if (error == 5 && expected == null && tracked > 0) {
                long current = SnapshotBirth(pid);
                if (current <= tracked)
                    throw new Exception("Access denied, cannot confirm PID reuse: " + pid + ":" + tracked + " observed=" + current);
                Console.Error.WriteLine("Confirmed PID reuse after access denial: {0}:{1} -> {2}", pid, tracked, current);
                return current;
            }
            throw new Win32Exception(error);
        }
        try {
            uint status = WaitForSingleObject(h, 0);
            if (status == 0) return 0;
            if (status != 258) throw new Exception("Invalid process wait.");
            long start, end, kernel, user;
            if (!GetProcessTimes(h, out start, out end, out kernel, out user)) throw new Win32Exception();
            if (end != 0) return 0;
            // Both the identity check and termination use the same open handle.
            if (expected != null && start.ToString() == expected && !TerminateProcess(h, 9)) throw new Win32Exception();
            return start;
        } finally { CloseHandle(h); }
    }

    static void Tree(int root, string inspectImage) {
        int self = Process.GetCurrentProcess().Id;
        var rows = new List<Entry>();
        IntPtr h = CreateToolhelp32Snapshot(2, 0);
        if (h == new IntPtr(-1)) throw new Win32Exception();
        try {
            Entry e = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
            if (!Process32FirstW(h, ref e)) throw new Win32Exception();
            do { if (e.Id != self) rows.Add(e); } while (Process32NextW(h, ref e));
            if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception();
        } finally { CloseHandle(h); }
        long first = Identity(root, null);
        if (first == 0) throw new Exception("Missing verifier process.");
        var births = new Dictionary<int, long> { {root, first} };
        var queue = new Queue<int>();
        queue.Enqueue(root);
        while (queue.Count > 0) {
            int parent = queue.Dequeue();
            foreach (Entry e in rows) {
                if (e.Parent != parent || births.ContainsKey(e.Id)) continue;
                long birth = Identity(e.Id, null);
                if (birth < births[parent]) continue;
                long memory;
                string path = "";
                try {
                    using (Process p = Process.GetProcessById(e.Id)) {
                        memory = p.WorkingSet64;
                        if (String.Equals(e.Image, inspectImage, StringComparison.OrdinalIgnoreCase))
                            path = p.MainModule.FileName;
                    }
                }
                catch (ArgumentException) { continue; }
                catch (InvalidOperationException) { continue; }
                if (Identity(e.Id, null) != birth) continue;
                births.Add(e.Id, birth);
                queue.Enqueue(e.Id);
                Console.WriteLine("{0}\t{1}\t{2}\t{3}\t{4}\t{5}", e.Id, parent, birth, memory, e.Image, path);
            }
        }
    }

    static void RegistryEntries() {
        const string path = @"Software\Google\Chrome\NativeMessagingHosts\dev.aside.bridge";
        foreach (RegistryHive hive in new [] {RegistryHive.CurrentUser, RegistryHive.LocalMachine})
            foreach (RegistryView view in new [] {RegistryView.Registry32, RegistryView.Registry64})
                using (RegistryKey root = RegistryKey.OpenBaseKey(hive, view))
                using (RegistryKey key = root.OpenSubKey(path, false)) {
                    string value = "-";
                    if (key != null) {
                        if (key.SubKeyCount != 0 || key.ValueCount != 1 || key.GetValueKind("") != RegistryValueKind.String)
                            throw new Exception("Unexpected host key shape.");
                        value = Convert.ToBase64String(Encoding.UTF8.GetBytes((string)key.GetValue("")));
                    }
                    Console.WriteLine("{0}/{1} {2}", hive, view, value);
                }
    }

    static void Private(string path) {
        bool dir = Directory.Exists(path);
        var acl = dir ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
        var me = WindowsIdentity.GetCurrent().User;
        if (!acl.GetOwner(typeof(SecurityIdentifier)).Equals(me) || (dir && !acl.AreAccessRulesProtected))
            throw new Exception("Unexpected owner or inherited directory ACL.");
        bool found = false;
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            if (rule.AccessControlType != AccessControlType.Allow) continue;
            if (rule.IdentityReference.Equals(me)) found = true;
            else if (rule.IdentityReference.Value != "S-1-5-18") throw new Exception("Unexpected ACL principal.");
        }
        if (!found) throw new Exception("Missing owner ACE.");
    }

    static void Listeners(int family) {
        int size = 0;
        if (GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 3, 0) != 122)
            throw new Exception("TCP observer unavailable.");
        for (int i = 0; i < 3; ++i) {
            IntPtr table = Marshal.AllocHGlobal(size);
            try {
                uint rc = GetExtendedTcpTable(table, ref size, false, family, 3, 0);
                if (rc == 122) continue;
                if (rc != 0) throw new Win32Exception((int)rc);
                int width = family == 2 ? 24 : 56, count = Marshal.ReadInt32(table);
                if (count < 0 || count > (size - 4) / width) throw new Exception("Malformed TCP table.");
                for (int n = 0; n < count; ++n) {
                    int start = 4 + n * width;
                    int offset = start + (family == 2 ? 8 : 20);
                    int port = Marshal.ReadByte(table, offset) * 256 + Marshal.ReadByte(table, offset + 1);
                    Console.WriteLine("{0} {1} {2}", family, Marshal.ReadInt32(table, start + width - 4), port);
                }
                return;
            } finally { Marshal.FreeHGlobal(table); }
        }
        throw new Exception("Unstable TCP table.");
    }

    static SecurityIdentifier LogonSid() {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 8, out token)) throw new Win32Exception();
        try {
            const int TokenLogonSid = 28;
            int size;
            GetTokenInformation(token, TokenLogonSid, IntPtr.Zero, 0, out size);
            if (Marshal.GetLastWin32Error() != 122 || size < IntPtr.Size * 3) throw new Win32Exception();
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                if (!GetTokenInformation(token, TokenLogonSid, buffer, size, out size)) throw new Win32Exception();
                // TOKEN_GROUPS contains an aligned array of SID_AND_ATTRIBUTES.
                if (Marshal.ReadInt32(buffer) != 1) throw new Exception("Expected one token logon SID.");
                return new SecurityIdentifier(Marshal.ReadIntPtr(buffer, IntPtr.Size));
            } finally { Marshal.FreeHGlobal(buffer); }
        } finally { CloseHandle(token); }
    }

    static void Pipe(string name) {
        IntPtr h = CreateFile(@"\\.\pipe\" + name, 0x20080, 0, IntPtr.Zero, 3, 0x110000, IntPtr.Zero);
        if (h == new IntPtr(-1)) throw new Win32Exception();
        try {
            uint pid;
            IntPtr sd, acl;
            if (!GetNamedPipeServerProcessId(h, out pid) ||
                GetSecurityInfo(h, 6, 4, IntPtr.Zero, IntPtr.Zero, out acl, IntPtr.Zero, out sd) != 0)
                throw new Exception("Could not identify named pipe owner and ACL.");
            try {
                byte[] data = new byte[GetSecurityDescriptorLength(sd)];
                Marshal.Copy(sd, data, 0, data.Length);
                var rules = new RawSecurityDescriptor(data, 0).DiscretionaryAcl;
                if (rules == null || rules.Count == 0) throw new Exception("Missing pipe DACL.");
                var logon = LogonSid();
                foreach (CommonAce rule in rules) {
                    SecurityIdentifier sid = rule.SecurityIdentifier;
                    if (!sid.IsWellKnown(WellKnownSidType.LogonIdsSid) ||
                        !logon.Equals(sid) ||
                        rule.AceQualifier != AceQualifier.AccessAllowed)
                        throw new Exception("Pipe ACL is not restricted to this logon.");
                }
                Console.WriteLine(pid);
            } finally { LocalFree(sd); }
        } finally { CloseHandle(h); }
    }

    static void Front() {
        IntPtr desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) throw new Exception("Input desktop not accessible.");
        CloseDesktop(desktop);
        IntPtr hwnd = GetForegroundWindow();
        int pid;
        if (GetWindowThreadProcessId(hwnd, out pid) == 0 || !IsWindowVisible(hwnd) || IsIconic(hwnd))
            throw new Exception("No visible foreground window.");
        Console.WriteLine("{0} {1} {2} {3} {4}", pid, hwnd.ToInt64(), GetDpiForWindow(hwnd),
            Process.GetCurrentProcess().SessionId, Process.GetProcessById(pid).SessionId);
    }

#if RESTRICTED_CONTROL
    // An enabled SeDebugPrivilege bypasses the control child's deny ACE.
    [DllImport("advapi32", SetLastError = true)]
    static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, IntPtr state,
                                             int size, IntPtr previous, IntPtr length);
    static void DisablePrivileges() {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x20, out token)) throw new Win32Exception();
        try {
            if (!AdjustTokenPrivileges(token, true, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero))
                throw new Win32Exception();
        } finally { CloseHandle(token); }
    }
#endif

    static int Main(string[] args) {
        try {
            Console.OutputEncoding = new UTF8Encoding(false);
            switch (args[0]) {
                case "tree": Tree(int.Parse(args[1]), args.Length > 2 ? args[2] : null); break;
                case "alive":
#if RESTRICTED_CONTROL
                    DisablePrivileges();
#endif
                    for (int i = 1; i < args.Length; ++i) {
                        string[] parts = args[i].Split(':');
                        long birth = long.Parse(parts[1]);
                        if (birth <= 0) throw new Exception("Invalid process creation time.");
                        if (Identity(int.Parse(parts[0]), null, birth) == birth) Console.WriteLine(parts[0]);
                    }
                    break;
                case "terminate": Identity(int.Parse(args[1]), args[2]); break;
                case "registration": RegistryEntries(); break;
                case "listeners": Listeners(2); Listeners(23); break;
                case "pipes":
                    for (int i = 1; i < args.Length; i++) Pipe(args[i]);
                    break;
                case "private": Private(args[1]); break;
                case "lock":
                    using (File.Open(args[1], FileMode.Open, FileAccess.Read, FileShare.None)) {
                        Console.WriteLine("locked");
                        Console.ReadLine();
                    }
                    break;
                case "minimized":
                    int owner;
                    var hwnd = new IntPtr(long.Parse(args[1]));
                    GetWindowThreadProcessId(hwnd, out owner);
                    if (owner != int.Parse(args[2]) || !IsIconic(hwnd))
                        throw new Exception("Original Chrome window is not minimized.");
                    break;
                case "front": Front(); break;
                case "events": Events(); break;
                default: throw new Exception("Unknown observer command.");
            }
            Console.WriteLine("OK");
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }
}
