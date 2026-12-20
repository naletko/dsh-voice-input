// DSH Voice Input: lower the Windows default playback volume while recording.
//
// The process is intentionally long-lived: the host keeps its stdin open for
// the whole recording. On "restore", EOF, or parent exit the original scalar
// volume is written back, so closing DSH (or losing the host process) restores
// the speakers instead of leaving them ducked.
using System;
using System.Globalization;
using System.Runtime.InteropServices;

namespace DshVoiceDuck
{
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    internal class MMDeviceEnumeratorComObject
    {
    }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        [PreserveSig] int Activate(
            ref Guid iid,
            int clsCtx,
            IntPtr activationParams,
            [MarshalAs(UnmanagedType.Interface)] out IAudioEndpointVolume endpoint);
    }

    // Only the leading methods are declared. COM vtable order is significant:
    // GetMasterVolumeLevelScalar is slot 6 and SetMasterVolumeLevelScalar is 4.
    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioEndpointVolume
    {
        [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
        [PreserveSig] int GetChannelCount(out uint count);
        [PreserveSig] int SetMasterVolumeLevel(float level, ref Guid eventContext);
        [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid eventContext);
        [PreserveSig] int GetMasterVolumeLevel(out float level);
        [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    }

    internal static class Program
    {
        private static string Quote(string value)
        {
            if (value == null) value = "";
            return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\"";
        }

        private static void Emit(string eventName, float? original, float? target, bool changed, string error)
        {
            string line = "{\"event\":" + Quote(eventName);
            if (original.HasValue) line += ",\"original\":" + original.Value.ToString("R", CultureInfo.InvariantCulture);
            if (target.HasValue) line += ",\"target\":" + target.Value.ToString("R", CultureInfo.InvariantCulture);
            line += ",\"changed\":" + (changed ? "true" : "false");
            if (error != null) line += ",\"message\":" + Quote(error);
            line += "}";
            Console.WriteLine(line);
            Console.Out.Flush();
        }

        [STAThread]
        public static int Main(string[] args)
        {
            double factor = 0.15;
            if (args.Length > 0)
            {
                double parsed;
                if (double.TryParse(args[0], NumberStyles.Float, CultureInfo.InvariantCulture, out parsed)) factor = parsed;
            }
            if (double.IsNaN(factor) || double.IsInfinity(factor) || factor <= 0) factor = 0.15;
            if (factor > 1) factor = 1;

            IMMDeviceEnumerator enumerator = null;
            IMMDevice device = null;
            IAudioEndpointVolume endpoint = null;
            float original = 0;
            float target = 0;
            bool changed = false;
            string error = null;
            Guid eventContext = Guid.Empty;

            try
            {
                enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
                int hr = enumerator.GetDefaultAudioEndpoint(0, 0, out device);
                if (hr != 0) throw new COMException("GetDefaultAudioEndpoint failed", hr);

                Guid iid = typeof(IAudioEndpointVolume).GUID;
                hr = device.Activate(ref iid, 23, IntPtr.Zero, out endpoint);
                if (hr != 0) throw new COMException("IMMDevice.Activate(IAudioEndpointVolume) failed", hr);

                hr = endpoint.GetMasterVolumeLevelScalar(out original);
                if (hr != 0) throw new COMException("GetMasterVolumeLevelScalar failed", hr);

                double desired = (double)original * factor;
                if (desired < 0) desired = 0;
                if (desired > 1) desired = 1;
                target = (float)desired;
                if (target < original - 0.0001f)
                {
                    hr = endpoint.SetMasterVolumeLevelScalar(target, ref eventContext);
                    if (hr != 0) throw new COMException("SetMasterVolumeLevelScalar failed", hr);
                    changed = true;
                }
                else
                {
                    target = original;
                }

                Emit("ducked", original, target, changed, null);
                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    string command = line.Trim().ToLowerInvariant();
                    if (command == "restore" || command == "stop" || command == "quit") break;
                }
            }
            catch (Exception ex)
            {
                error = ex.Message;
            }
            finally
            {
                if (endpoint != null && changed)
                {
                    try
                    {
                        int restoreHr = endpoint.SetMasterVolumeLevelScalar(original, ref eventContext);
                        if (restoreHr != 0 && error == null) error = "Restoring the original volume failed: HRESULT " + restoreHr.ToString(CultureInfo.InvariantCulture);
                    }
                    catch (Exception ex)
                    {
                        if (error == null) error = "Restoring the original volume failed: " + ex.Message;
                    }
                }
                if (endpoint != null) Marshal.FinalReleaseComObject(endpoint);
                if (device != null) Marshal.FinalReleaseComObject(device);
                if (enumerator != null) Marshal.FinalReleaseComObject(enumerator);
            }

            if (error != null)
            {
                Emit("error", original, target, changed, error);
                return 1;
            }
            Emit("restored", original, target, changed, null);
            return 0;
        }
    }
}
