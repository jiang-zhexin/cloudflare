import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { URL } from "node:url";

import {
  bundledBoot,
  bundledKernelUrl,
  CowDisk,
  createKernel,
  decodeKwsparse,
  directBackend,
  fetchDistro,
  gunzipIfNeeded,
  loadKernelModule,
  SparseBase,
} from "unkernel/node";
import unkernel from "unkernel/package.json" with { type: "json" };

const packages = ["bash", "git", "ripgrep"];
const alpinePath = "public/alpine.erofs";
const initrdPath = "public/initrd.cpio";
const cacheDir = "node_modules/.cache";
const cachePath = `${cacheDir}/.image-cache`;

// The kernel's kw layer overlays Alpine. Filter its newc archive without
// extracting it on the host (which may not support Unix modes or symlinks).
function stripInstallers(archive: Buffer): Buffer {
  const entries: Buffer[] = [];
  const align = (n: number) => Math.ceil(n / 4) * 4;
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
    const installer =
      name.startsWith("kw/layer/usr/lib/kw/bin/") &&
      archive.toString("utf8", start, start + size) === "../shim";
    if (!installer && name !== "kw/layer/usr/lib/kw/shim")
      entries.push(archive.subarray(offset, end));
    if (name === "TRAILER!!!") return Buffer.concat(entries);
    offset = end;
  }
  throw new Error("Missing initrd trailer");
}

async function build(piEnv: Buffer, key: string) {
  console.log(
    `Building Alpine for unkernel ${unkernel.version} with pi-env and ${packages.join(", ")}`,
  );
  // fetchDistro selects and verifies the release matching the installed SDK.
  const distro = await fetchDistro("alpine");
  const kernel = await loadKernelModule(bundledKernelUrl);
  const { initrd, datadisk } = bundledBoot(kernel);
  if (!initrd || !datadisk) throw new Error("Missing bundled initrd or data disk");
  const filtered = stripInstallers(Buffer.from(await gunzipIfNeeded(initrd)));
  const template = decodeKwsparse(await gunzipIfNeeded(datadisk));
  const vm = await createKernel({
    kernel,
    distro,
    initrd: filtered,
    memoryMiB: 256,
    jit: false,
    disks: [await new CowDisk(SparseBase.fromKwsparse(template)).open()],
    net: directBackend(),
  });
  try {
    const result = await vm.exec(
      "/bin/sh",
      [
        "-ec",
        String.raw`
      if command -v node || command -v uv; then
        echo 'Unexpected installer in unkernel initrd' >&2
        exit 1
      fi
      mkdir /data/stage
      cd /data/stage
      cp -a /run/kw-lower/kw/distro/. .
      cat > usr/local/bin/pi-env
      chmod 755 usr/local/bin/pi-env
      usr/local/bin/pi-env --version
      /etc/kw-apk-enable
      apk add erofs-utils
      cp /etc/apk/repositories etc/apk/
      apk --root /data/stage --no-cache add "$@"
      rm -f etc/profile.d/kw-apk.sh
      printf '%s\n' '#!/bin/sh' 'exit 127' > etc/kw-apk-install
      echo "alpine-$0-$(sha256sum lib/apk/db/installed | cut -c1-12)" > usr/lib/kw-image
      mkfs.erofs --quiet -L kwroot -zlz4hc /data/alpine.erofs .
    `,
        key.slice(0, 16),
        ...packages,
      ],
      { user: "root", input: piEnv },
    );
    if (result.exitCode !== 0)
      throw new Error(`Alpine build failed: ${result.stdout}\n${result.stderr}`);
    const image = await vm.exec("cat", ["/data/alpine.erofs"], {
      user: "root",
      encoding: "buffer",
    });
    if (image.exitCode !== 0 || !image.stdout.length)
      throw new Error("Failed to export Alpine image");
    if (image.stdout.length > 25 * 1024 * 1024)
      throw new Error("Alpine exceeds the 25 MiB ASSETS limit");
    await mkdir("public", { recursive: true });
    for (const [path, data] of [
      [alpinePath, image.stdout],
      [initrdPath, filtered],
    ] as const) {
      const temp = `${path}.${process.pid}.tmp`;
      await writeFile(temp, data);
      await rename(temp, path);
      console.log(`${path}: ${data.length} bytes`);
    }
    await mkdir(cacheDir, { recursive: true });
    await writeFile(cachePath, key);
  } finally {
    vm.stop();
    await vm.exited;
  }
}

const piEnv = await readFile(
  new URL("../bin/pi-env-linux-arm64/pi-env", import.meta.resolve("@earendil-works/pi-env")),
);
const key = createHash("sha256")
  .update(unkernel.version)
  .update(piEnv)
  .update(await readFile(import.meta.filename))
  .digest("hex");
if (
  process.argv.includes("--force") ||
  !existsSync(alpinePath) ||
  !existsSync(initrdPath) ||
  (await readFile(cachePath, "utf8").catch(() => "")) !== key
) {
  await build(piEnv, key);
}
