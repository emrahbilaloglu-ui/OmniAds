"""Run the R1b read-compatibility seam on a disposable local PostgreSQL 16."""
import os
import pathlib
import shutil
import socket
import subprocess
import tempfile


def run_fixture():
    found = shutil.which("initdb")
    default_bin = pathlib.Path(found).parent if found else "/opt/homebrew/opt/postgresql@16/bin"
    bin_dir = pathlib.Path(os.environ.get("EPHEMERAL_PG_BIN_DIR", default_bin))

    def pg(command, *args, quiet=True):
        return subprocess.run([str(bin_dir / command), *map(str, args)], check=True,
                              stdout=subprocess.DEVNULL if quiet else subprocess.PIPE, text=True,
                              env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LC_ALL": "C"})

    if "(PostgreSQL) 16." not in pg("initdb", "--version", quiet=False).stdout:
        raise RuntimeError("The experiment requires PostgreSQL 16")

    with tempfile.TemporaryDirectory(prefix="adsecute-r1b-pg-") as directory:
        root = pathlib.Path(directory)
        with socket.socket() as selection:
            selection.bind(("127.0.0.1", 0))
            port = selection.getsockname()[1]
        if port <= 20000:
            raise RuntimeError("Refusing a non-fixture port")

        data = root / "data"
        pg("initdb", "-D", data, "-U", "fixture", "--auth=trust", "--encoding=UTF8", "--no-locale")
        pg("pg_ctl", "-D", data, "-l", root / "server.log", "-o", f"-h 127.0.0.1 -p {port} -k {root}", "-w", "start")
        try:
            pg("createdb", "-h", "127.0.0.1", "-p", port, "-U", "fixture", "native_r1b_fixture")
            url = f"postgresql://fixture@127.0.0.1:{port}/native_r1b_fixture"
            env = dict(PATH=os.environ.get("PATH", "/usr/bin:/bin"), HOME=str(root),
                       ADSECUTE_EPHEMERAL_DB_SEAM="1", DATABASE_URL=url,
                       DATABASE_URL_UNPOOLED=url, DB_SSL_MODE="disable", NODE_ENV="test")
            subprocess.run([
                "./node_modules/.bin/vitest", "run", "--disableConsoleIntercept",
                "app/api/creatives/decision-engine-v3/evidence/route.db.test.ts",
                "app/api/creatives/decision-engine-v3/evidence/route.test.ts",
                "lib/creative-decision-engine/__tests__/native-retained-reader-lifecycle.test.ts",
            ], check=True, env=env)
        finally:
            pg("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


if __name__ == "__main__":
    run_fixture()
