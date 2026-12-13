import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { URL } from "node:url";

import {
  bundledBoot,
  bundledKernelUrl,
  fetchDistro,
  gunzipIfNeeded,
  loadKernelModule,
} from "unkernel/node";

const imagePath = "public/initrd.cpio";
const alpinePath = "public/alpine.erofs";
const align = (n: number) => Math.ceil(n / 4) * 4;

// newc entries have a 110-byte header, a NUL-terminated path and file data.
// The path and data each end on a four-byte boundary.
function layerEntry(path: string, mode: number, data: Buffer = Buffer.alloc(0), owner = 0): Buffer {
  const name = Buffer.from(`kw/layer/${path}\0`);
  // ino, mode, uid, gid, nlink, mtime, size, dev/rdev pairs, namesize, check
  const fields = [1, mode, owner, owner, 1, 0, data.length, 0, 0, 0, 0, name.length, 0];
  const header = "070701" + fields.map((n) => n.toString(16).padStart(8, "0")).join("");
  const start = align(header.length + name.length);
  const entry = Buffer.alloc(start + align(data.length));
  entry.write(header, "ascii");
  name.copy(entry, header.length);
  data.copy(entry, start);
  return entry;
}

// unkernel overlays kw/layer on the distro root without modifying the Alpine image.
function buildInitrd(archive: Buffer, piEnv: Buffer): Buffer {
  const entries: Buffer[] = [];
  let offset = 0;
  while (offset < archive.length) {
    const header = archive.toString("ascii", offset, offset + 110);
    if (!header.startsWith("070701")) throw new Error("Unsupported unkernel initrd format");
    const size = Number.parseInt(header.slice(54, 62), 16);
    const nameEnd = offset + 110 + Number.parseInt(header.slice(94, 102), 16);
    const name = archive.toString("utf8", offset + 110, nameEnd - 1);
    const start = align(nameEnd);
    const end = align(start + size);
    if (!(end > offset && end <= archive.length)) throw new Error("Invalid initrd entry");
    if (name === "TRAILER!!!") {
      entries.push(
        layerEntry("usr/lib/kw/pi-env", 0o100755, piEnv),
        // An OverlayFS whiteout (character device 0:0) hides only the distro's README.
        layerEntry("home", 0o040755),
        layerEntry("home/user", 0o040700, Buffer.alloc(0), 1000),
        layerEntry("home/user/README", 0o020000),
        // Missing commands must not trigger apk, including curl and foreign binaries.
        layerEntry("etc/profile.d/kw-apk.sh", 0o100644),
        layerEntry("etc/kw-apk-install", 0o100755, Buffer.from("#!/bin/sh\nexit 127\n")),
        layerEntry("etc/kw-binfmt.sh", 0o100755, Buffer.from("#!/bin/sh\nexit 0\n")),
        layerEntry("usr/local/bin/curl", 0o120777, Buffer.from("/usr/bin/curl")),
        archive.subarray(offset),
      );
      return Buffer.concat(entries);
    }
    const installer =
      name.startsWith("kw/layer/usr/lib/kw/bin/") &&
      archive.toString("utf8", start, start + size) === "../shim";
    if (!installer && name !== "kw/layer/usr/lib/kw/shim")
      entries.push(archive.subarray(offset, end));
    offset = end;
  }
  throw new Error("Missing initrd trailer");
}

const { initrd } = bundledBoot(await loadKernelModule(bundledKernelUrl));
if (!initrd) throw new Error("Missing bundled unkernel initrd");
const piEnv = await readFile(
  new URL("../bin/pi-env-linux-arm64/pi-env", import.meta.resolve("@earendil-works/pi-env")),
);
const image = buildInitrd(Buffer.from(await gunzipIfNeeded(initrd)), piEnv);
if (image.length > 25 * 1024 * 1024) throw new Error("initrd exceeds the 25 MiB ASSETS limit");

const alpine = await fetchDistro("alpine");
await mkdir("public", { recursive: true });
const temp = `${imagePath}.${process.pid}.tmp`;
await writeFile(temp, image);
await copyFile(alpine, alpinePath);
await rename(temp, imagePath);
console.log(`${imagePath}: ${image.length} bytes`);
