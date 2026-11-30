"""Download and verify the upstream single-file, split ZIP catalog."""

import concurrent.futures
import struct
import time
import zlib
from dataclasses import dataclass
from pathlib import Path
from urllib.request import Request, urlopen

BASE = "https://yaqwsx.github.io/jlcparts/data/"


def request(name, **headers):
    headers["User-Agent"] = "LCSC-Workbench/1.0"
    return urlopen(Request(BASE + name, headers=headers), timeout=45)


@dataclass(frozen=True)
class Manifest:
    volumes: tuple[str, ...]
    tag: str | None
    crc: int
    compressed_size: int
    size: int
    name: bytes
    offset: int

    @property
    def version(self):
        return f"{self.crc:08x}:{self.compressed_size}:{self.size}:{len(self.volumes)}"


def read_manifest():
    with request("cache.zip", Range="bytes=-65557") as response:
        if response.status != 206:
            raise OSError("Could not read the JLCParts archive directory.")
        tail = response.read(65558)
        tag = response.headers.get("ETag")
    end = tail.rfind(b"PK\x05\x06")
    if end < 0 or len(tail) < end + 22:
        raise ValueError("The JLCParts archive directory is incomplete.")
    disk, directory_disk, disk_count, count, length, _, comment = struct.unpack_from("<4H2IH", tail, end + 4)
    if not (disk <= 99 and disk == directory_disk and disk_count == count == 1
            and 46 <= length <= end and end + 22 + comment == len(tail)):
        raise ValueError("The JLCParts archive format has changed.")
    entry = tail[end - length:end]
    if entry[:4] != b"PK\x01\x02":
        raise ValueError("The JLCParts archive is missing its source entry.")
    flags, codec = struct.unpack_from("<HH", entry, 8)
    crc, compressed_size, size = struct.unpack_from("<III", entry, 16)
    name_length, _, _, first_disk = struct.unpack_from("<4H", entry, 28)
    offset = struct.unpack_from("<I", entry, 42)[0]
    name = entry[46:46 + name_length]
    if (flags & 1 or codec != 8 or first_disk != 0 or name not in (b"cache.sqlite3", b"cache-v2.sqlite3")
            or not (0 < compressed_size < 3_000_000_000 and 0 < size < 4_294_967_295)):
        raise ValueError("The JLCParts source file uses an unsupported ZIP format.")
    volumes = tuple(f"cache.z{i:02}" for i in range(1, disk + 1)) + ("cache.zip",)
    return Manifest(volumes, tag, crc, compressed_size, size, name, offset)


def download(directory, notify, *, reuse=False, approved_version=None):
    manifest = read_manifest()
    if approved_version is not None and approved_version != manifest.version:
        raise ValueError("The JLCParts archive changed. Select Refresh catalog to check the new download size.")
    directory = Path(directory)

    def fetch(volume):
        target = directory / volume
        if reuse and target.is_file():
            return target
        for attempt in range(3):
            try:
                with request(volume) as response, target.open("wb") as output:
                    if volume == "cache.zip" and manifest.tag and response.headers.get("ETag") != manifest.tag:
                        raise OSError("The JLCParts archive changed during the download.")
                    length = int(response.headers.get("Content-Length", 0))
                    written = 0
                    while chunk := response.read(1024 * 1024):
                        output.write(chunk)
                        written += len(chunk)
                    if not written or (length and length != written):
                        raise OSError(f"{volume} did not download completely.")
                return target
            except OSError:
                if attempt == 2:
                    raise
                time.sleep(attempt + 1)

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        pending = {pool.submit(fetch, volume) for volume in manifest.volumes}
        for i, future in enumerate(concurrent.futures.as_completed(pending), 1):
            future.result()
            notify(f"Downloading JLCParts ({i}/{len(manifest.volumes)} files)")
    notify("Verifying the JLCParts archive…")
    target = directory / "source.sqlite3"
    decoder = zlib.decompressobj(-15)
    remaining, extracted, checksum = manifest.compressed_size, 0, 0
    with target.open("wb") as output:
        for i, volume in enumerate(manifest.volumes):
            with (directory / volume).open("rb") as stream:
                if i == 0:
                    stream.seek(manifest.offset)
                    header = stream.read(30)
                    if header[:4] != b"PK\x03\x04" or len(header) != 30:
                        raise ValueError("The JLCParts source header is invalid.")
                    name_len, extra_len = struct.unpack_from("<2H", header, 26)
                    if stream.read(name_len) != manifest.name:
                        raise ValueError("The JLCParts source filename does not match the archive directory.")
                    stream.seek(extra_len, 1)
                while remaining and (chunk := stream.read(min(remaining, 256 * 1024))):
                    remaining -= len(chunk)
                    raw = decoder.decompress(chunk)
                    extracted += len(raw)
                    if extracted > manifest.size:
                        raise ValueError("The JLCParts data exceeded the expected size.")
                    checksum = zlib.crc32(raw, checksum)
                    output.write(raw)
    if (remaining or not decoder.eof or decoder.unused_data
            or extracted != manifest.size or checksum != manifest.crc):
        raise ValueError("The JLCParts archive did not match its checksum. Try again.")
    return target
