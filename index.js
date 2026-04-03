import Fuse from "fuse-native";

const LOG_OPS = false;

// Parse and validate arguments

const args = process.argv.toSpliced(0, 2);
if (args.length !== 2 || args.includes("-h") || args.includes("--help")) {
	console.warn(`Usage: htfs [endpoint] [mountpoint]`);
	process.exit(1);
}
let [endpoint, mountpoint] = args;

if (!endpoint.startsWith("http://") && !endpoint.startsWith("https://")) {
	console.warn("htfs: endpoint must start with http:// or https://");
	process.exit(1);
}
if (endpoint.at(-1) === "/") endpoint = endpoint.substring(0, endpoint.length - 1);


/**
 * Returns either:
 * 	   403     - (if HTTP 403)
 * 	   404     - (if HTTP 404)
 * 	   null    - (if another HTTP non-OK response)
 * 	   { date: Date, dir: true }                   - (if a directory)
 * 	   { date: Date, dir: false, size: number }    - (if a file)
 */
async function fetchMetadata(path) {
	const response = await fetch(endpoint + encodeURI(path), { method: "HEAD", redirect: "manual" });
	if (response.status === 403) return 403;
	if (response.status === 404) return 404;
	if (!response.ok && response.status !== 301) return null;

	const isDirectory = path.at(-1) === "/" || (response.status === 301 && response.headers.get("location").at(-1) === "/");
	const date = new Date(response.headers.get("last-modified") ?? 0);
	const size = +response.headers.get("content-length");
	
	if (isDirectory) return { date, dir: true };
	return { date, dir: false, size };
}

function parseDirectories(html) {
	let dirs = html.match(/<a\s.+>/gi);
	if (!dirs) return [];
	dirs = dirs.map(anchor => anchor.match(/href="(.+)"/i)?.[1]);
	dirs = dirs.filter(d => d);
	dirs = dirs.map(d => {
		try {
			d = decodeURIComponent(d);
			if (d.at(-1) === "/") d = d.substring(0, d.length - 1);
			if (d === "..") return null;
			return d;
		} catch {
			return null;
		}
	});
	dirs = dirs.filter(d => d);
	return dirs;
}

const ops = {
	getattr: function getattr(path, cb) {
		if (LOG_OPS) console.log(`[getattr] "${path}"`);
		fetchMetadata(path)
			.then(metadata => {
				if (metadata === 403) return cb(Fuse.EPERM);
				if (metadata === 404) return cb(Fuse.ENOENT);
				if (metadata === null) return cb(Fuse.EIO);

				return cb(0, {
					mtime: metadata.date,
					atime: metadata.date,
					ctime: metadata.date,
					size: metadata.size ?? 0,
					mode: metadata.dir ? 0o40555 : 0o100444,
				});
			})
			.catch(err => {
				console.warn(`htfs: ${err.message}`);
				return cb(Fuse.EIO);
			});
	},
	readdir: function readdir(path, cb) {
		if (LOG_OPS) console.log(`[readdir] "${path}"`);

		fetch(endpoint + encodeURI(path))
			.then(response => {
				if (response.status === 403) return cb(Fuse.EPERM);
				if (response.status === 404) return cb(Fuse.ENOENT);
				if (!response.ok) return cb(Fuse.EIO);

				response.text().then(html => cb(0, parseDirectories(html)));
			})
			.catch(err => {
				console.warn(`htfs: ${err.message}`);
				return cb(Fuse.EIO);
			});
	},
	open: function open(path, flags, cb) {
		if (flags & 0x243) return cb(Fuse.EROFS); // disallow O_WRONLY, O_RDWR, O_CREAT, O_TRUNC
		if (LOG_OPS) console.log(`[open] "${path}" flags=0x${flags.toString(16)}`);
		
		fetchMetadata(path).then(metadata => {
			if (metadata === 403) return cb(Fuse.EPERM);
			if (metadata === 404) return cb(Fuse.ENOENT);
			if (metadata === null) return cb(Fuse.EIO);

			return cb(0, 0);
		}).
		catch(err => {
			console.warn(`htfs: ${err.message}`);
			return cb(Fuse.EIO);
		});
	},
	read: function read(path, fd, buf, len, pos, cb) {
		if (LOG_OPS) console.log(`[read] "${path}" pos=${pos} len=${len}`);

		const range = `bytes=${pos}-${pos + len - 1}`;
		fetch(endpoint + encodeURI(path), { headers: { range } }).then(response => {
			if (response.status === 403) return cb(Fuse.EPERM);
			if (response.status === 404) return cb(Fuse.ENOENT);
			if (!response.ok) cb(Fuse.EIO);

			if (response.status === 206) {
				response.arrayBuffer().then(r => {
					const count = r.byteLength;
					const responseBuffer = Buffer.from(r);
					responseBuffer.copy(buf, 0, 0, count);
					cb(count);
				});
			} else {
				response.bytes().then(b => {
					const slice = b.subarray(pos, pos + len);
					Buffer.from(slice).copy(buf);
					cb(slice.length);
				});
			}
		})
		.catch(err => {
			console.warn(`htfs: ${err.message}`);
			return cb(Fuse.EIO);
		});
	},

	mkdir: (path, mode, cb) => cb(Fuse.EROFS),
	rmdir: (path, cb) => cb(Fuse.EROFS),
	unlink: (path, cb) => cb(Fuse.EROFS),
	write: (path, fd, buffer, length, position, cb) => cb(Fuse.EROFS),
	rename: (src, dest, cb) => cb(Fuse.EROFS),
	truncate: (path, size, cb) => cb(Fuse.EROFS),
	create: (path, mode, cb) => cb(Fuse.EROFS),
	chmod: (path, mode, cb) => cb(Fuse.EROFS),
	chown: (path, uid, gid, cb) => cb(Fuse.EROFS),
	utimens: (path, atime, mtime, cb) => cb(0),
	statfs: (path, cb) => cb(0, { bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0 })
};

const fuse = new Fuse(mountpoint, ops, { debug: false });
fuse.mount(err => {
	if (err) {
		console.warn("htfs: " + err.message);
		process.exit(1);
	}
	console.log(`"${endpoint}" mounted in "${mountpoint}"`);
});

let sigIntCounter = 0;
process.on("SIGINT", () => {
	if (sigIntCounter++ > 0) process.exit(0);

	console.log(`\runmounting "${mountpoint}"...`);
	fuse.unmount(mountpoint, err => {
		if (err) {
			console.warn("htfs: " + err.message);
			process.exit(1);
		}
		process.exit(0);
	});
});
