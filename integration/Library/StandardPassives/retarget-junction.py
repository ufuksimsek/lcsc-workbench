"""Atomically retarget an existing Windows directory junction via DeviceIoControl."""

import ctypes
import os
import struct
import sys

GENERIC_WRITE = 0x40000000
FILE_SHARE_ALL = 0x7
OPEN_EXISTING = 3
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400
FSCTL_SET_REPARSE_POINT = 0x000900A4
IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


def retarget(junction, target):
    junction_path = os.path.abspath(junction)
    target_path = os.path.abspath(target)
    if not os.path.isdir(target_path):
        raise FileNotFoundError("The library revision directory does not exist.")

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetFileAttributesW.argtypes = [ctypes.c_wchar_p]
    kernel32.GetFileAttributesW.restype = ctypes.c_uint32
    attrs = kernel32.GetFileAttributesW(junction_path)
    if attrs == 0xFFFFFFFF or not (attrs & FILE_ATTRIBUTE_REPARSE_POINT):
        raise OSError("The library path is not a directory junction.")

    substitute = ("\\??\\" + target_path).encode("utf-16-le")
    display = target_path.encode("utf-16-le")
    data_length = 12 + len(substitute) + len(display)
    payload = (
        struct.pack(
            "<IHHHHHH",
            IO_REPARSE_TAG_MOUNT_POINT,
            data_length,
            0,
            0,
            len(substitute),
            len(substitute) + 2,
            len(display),
        )
        + substitute
        + b"\x00\x00"
        + display
        + b"\x00\x00"
    )

    kernel32.CreateFileW.argtypes = [
        ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
        ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
    ]
    kernel32.CreateFileW.restype = ctypes.c_void_p
    kernel32.DeviceIoControl.argtypes = [
        ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32,
        ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p,
    ]
    kernel32.DeviceIoControl.restype = ctypes.c_int
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel32.CloseHandle.restype = ctypes.c_int

    handle = kernel32.CreateFileW(
        junction_path,
        GENERIC_WRITE,
        FILE_SHARE_ALL,
        None,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        None,
    )
    if handle == INVALID_HANDLE_VALUE:
        err = ctypes.get_last_error()
        raise ctypes.WinError(err)
    try:
        written = ctypes.c_uint32(0)
        ok = kernel32.DeviceIoControl(
            handle,
            FSCTL_SET_REPARSE_POINT,
            payload,
            len(payload),
            None,
            0,
            ctypes.byref(written),
            None,
        )
        if not ok:
            err = ctypes.get_last_error()
            raise ctypes.WinError(err)
    finally:
        kernel32.CloseHandle(handle)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: retarget-junction.py <junction> <target>")
    retarget(sys.argv[1], sys.argv[2])
