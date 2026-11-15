"""Servidor local de la app.  Uso:  python tools/serve.py [puerto] [puerto_https] [--no-tunnel]

Sirve la app desde la raíz del proyecto, sin caché y con HTTP/1.1 (Content-Length +
keep-alive), que evita descargas cortadas de los archivos grandes como data/jezero_dem.bin.

Demo con teléfono:
  * Túnel HTTPS público con cloudflared (tools/bin/cloudflared.exe), activo por defecto si
    cloudflared está disponible; --no-tunnel lo desactiva. El móvil
    se conecta por internet, así que funciona aunque la Wi-Fi aísle los dispositivos (eduroam,
    UPVNET...) o el firewall bloquee las conexiones entrantes. Por el túnel solo se sirven
    phone.html y /api/phone; el resto del proyecto sigue siendo solo local.
  * Puerto HTTPS (por defecto puerto + 1) con un certificado autofirmado que se genera
    con OpenSSL la primera vez (tools/.cert), para conectar por la red local sin túnel.
  * POST /api/phone?s=<sesión>   el móvil envía {type: hello|pos|ping|bye, lat, lon, acc, ...}
  * GET  /api/stream?s=<sesión>  la app recibe esos mensajes por Server-Sent Events
  * GET  /api/info               URL del túnel, IPs locales y puerto HTTPS, para el código QR
"""
import atexit
import json
import math
import os
import queue
import re
import shutil
import socket
import ssl
import subprocess
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CERT_DIR = os.path.join(ROOT, "tools", ".cert")
SID_RE = re.compile(r"^[a-z0-9]{6,32}$")
MAX_BODY = 4096
MAX_STATE = 3 * 1024 * 1024                   # estado del mapa e imagen que la app manda para el móvil
STATE = {}                                    # sesión -> (versión, JSON con rutas y posición)
MAPS = {}                                     # sesión -> imagen JPEG del mapa
MSG_TYPES = {"hello", "pos", "ping", "bye", "step", "head"}  # step: paso detectado; head: rumbo de la brújula
NUM_FIELDS = ("lat", "lon", "acc", "heading", "speed", "t", "dir", "rel")  # rel: dirección del paso respecto al frente (grados)
TUNNEL_PATHS = {"/phone.html", "/js/steps.js", "/api/phone", "/api/state", "/api/map"}  # lo único accesible desde internet por el túnel
TUNNEL = {"state": "off", "url": None}        # off | starting | ready | error


# ---------- Reparto de mensajes del móvil a las pestañas suscritas ----------
class Hub:
    def __init__(self):
        self.lock = threading.Lock()
        self.subs = {}  # sesión -> conjunto de colas, una por pestaña conectada

    def subscribe(self, sid):
        q = queue.Queue(maxsize=200)
        with self.lock:
            self.subs.setdefault(sid, set()).add(q)
        return q

    def unsubscribe(self, sid, q):
        with self.lock:
            s = self.subs.get(sid)
            if s is not None:
                s.discard(q)
                if not s:
                    del self.subs[sid]

    def publish(self, sid, msg):
        with self.lock:
            targets = list(self.subs.get(sid, ()))
        data = json.dumps(msg, separators=(",", ":"))
        for q in targets:
            try:
                q.put_nowait(data)
            except queue.Full:
                pass
        return len(targets)


HUB = Hub()


class Server(ThreadingHTTPServer):
    """En Windows, SO_REUSEADDR deja que dos servidores escuchen en el mismo puerto y se repartan
    las peticiones al azar (la pestaña escucha en uno y el móvil envía al otro). Se reserva en exclusiva."""
    allow_reuse_address = os.name != "nt"

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return  # el navegador cerró la conexión: no es un error del servidor
        super().handle_error(request, client_address)

    def server_bind(self):
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_EXCLUSIVEADDRUSE", -5), 1)
        super().server_bind()
CONFIG: dict[str, int | None] = {"https_port": None}


def lan_ips():
    """IPv4 de la red local; la primera es la de la ruta por defecto."""
    ips = []
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # UDP sin enviar nada: solo elige la interfaz de salida
        ips.append(s.getsockname()[0])
    except OSError:
        pass
    finally:
        s.close()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = str(info[4][0])
            if ip not in ips and not ip.startswith("127."):
                ips.append(ip)
    except OSError:
        pass
    return ips or ["127.0.0.1"]


def clean_message(raw):
    if not isinstance(raw, dict) or raw.get("type") not in MSG_TYPES:
        return None
    msg = {"type": raw["type"]}
    for k in NUM_FIELDS:
        v = raw.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
            msg[k] = float(v)
    if msg["type"] == "pos":
        if not ("lat" in msg and "lon" in msg and -90 <= msg["lat"] <= 90 and -180 <= msg["lon"] <= 180):
            return None
    return msg


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, format, *args):  # noqa: A002 - sin registro por petición
        return

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def session(self, url):
        sid = parse_qs(url.query).get("s", [""])[0]
        return sid if SID_RE.match(sid) else None

    def list_directory(self, path):  # no se listan carpetas (tools/.cert incluida)
        self.send_error(404)
        return None

    def from_tunnel(self):
        return "Cf-Ray" in self.headers or "Cf-Connecting-Ip" in self.headers

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path.startswith("/tools/") or (self.from_tunnel() and url.path not in TUNNEL_PATHS):
            return self.send_error(404)
        if url.path == "/api/info":
            return self.send_json({
                "ips": lan_ips(), "httpsPort": CONFIG["https_port"], "tunnel": TUNNEL["state"],
                "publicUrl": TUNNEL["url"] if TUNNEL["state"] == "ready" else None,
            })
        if url.path == "/api/state":      # el móvil pide el mapa en vivo; `v` es la versión que ya tiene
            sid = self.session(url)
            if not sid:
                return self.send_error(400)
            v, body = STATE.get(sid, (0, b""))
            if not body or parse_qs(url.query).get("v", [""])[0] == str(v):
                return self.send_json({"v": v, "same": True})
            return self.send_raw(body, "application/json")
        if url.path == "/api/map":
            sid = self.session(url)
            body = MAPS.get(sid) if sid else None
            if not body:
                return self.send_error(404)
            return self.send_raw(body, "image/jpeg")
        if url.path == "/api/stream":
            sid = self.session(url)
            return self.stream(sid) if sid else self.send_error(400)
        return super().do_GET()

    def send_raw(self, body, ctype):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def store(self, url):
        """La app de control deja aquí el mapa para el móvil. Solo se acepta en local, nunca por el túnel."""
        sid = self.session(url)
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if self.from_tunnel() or not sid or n <= 0 or n > MAX_STATE:
            return self.send_error(400)
        body = self.rfile.read(n)
        box = STATE if url.path == "/api/state" else MAPS
        if len(box) > 16 and sid not in box:
            box.clear()                       # sesiones viejas: no se acumulan
        if box is STATE:
            try:
                v = json.loads(body).get("v", 0)
            except (ValueError, AttributeError):
                return self.send_error(400)
            box[sid] = (v, body)
        else:
            box[sid] = body
        self.send_json({"ok": True})

    def do_POST(self):
        url = urlsplit(self.path)
        if url.path in ("/api/state", "/api/map"):
            return self.store(url)
        if url.path != "/api/phone":
            return self.send_error(404)
        via = " (túnel)" if self.from_tunnel() else ""
        sid = self.session(url)
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if not sid or n <= 0 or n > MAX_BODY:
            return self.send_error(400)
        try:
            msg = clean_message(json.loads(self.rfile.read(n)))
        except ValueError:
            msg = None
        if msg is None:
            return self.send_error(400)
        listeners = HUB.publish(sid, msg)
        if msg["type"] != "head":  # el rumbo llega varias veces por segundo: no se registra
            extra = f" ±{msg['acc']:.0f} m" if "acc" in msg else ""
            if msg["type"] == "step":
                extra = " " + {0: "adelante", 180: "atrás", 90: "derecha", -90: "izquierda"}.get(round(msg.get("rel", 0)), "adelante")
            print(f"[móvil {sid}{via}] {msg['type']}{extra} -> {listeners} pestaña(s) escuchando", flush=True)
        self.send_json({"ok": True, "listeners": listeners})

    def stream(self, sid):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        q = HUB.subscribe(sid)
        print(f"[app {sid}] pestaña conectada al flujo de posiciones", flush=True)
        try:
            self.wfile.write(b"retry: 2000\n\n")
            while True:
                try:
                    chunk = f"data: {q.get(timeout=15)}\n\n"
                except queue.Empty:
                    chunk = ": keepalive\n\n"
                self.wfile.write(chunk.encode())
        except OSError:  # la pestaña se cerró
            pass
        finally:
            HUB.unsubscribe(sid, q)


# ---------- HTTPS para el móvil ----------
def find_openssl():
    exe = shutil.which("openssl")
    if exe:
        return exe
    # Git para Windows trae OpenSSL: se busca junto a git.exe y en las rutas habituales.
    roots = []
    git = shutil.which("git")
    if git:
        roots.append(os.path.dirname(os.path.dirname(os.path.realpath(git))))
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
        if base:
            roots += [os.path.join(base, "Git"), os.path.join(base, "Programs", "Git")]
    for root in roots:
        for sub in (r"mingw64\bin\openssl.exe", r"usr\bin\openssl.exe"):
            path = os.path.join(root, sub)
            if os.path.isfile(path):
                return path
    return None


def ensure_cert(ips):
    cert, key = os.path.join(CERT_DIR, "cert.pem"), os.path.join(CERT_DIR, "key.pem")
    if os.path.isfile(cert) and os.path.isfile(key):
        return cert, key
    exe = find_openssl()
    if not exe:
        return None
    os.makedirs(CERT_DIR, exist_ok=True)
    san = ",".join(["DNS:localhost", "IP:127.0.0.1"] + [f"IP:{ip}" for ip in ips])
    try:
        subprocess.run(
            [exe, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
             "-days", "825", "-subj", "/CN=Jezero demo", "-addext", f"subjectAltName={san}"],
            check=True, capture_output=True, timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as e:
        print(f"No se pudo generar el certificado: {e}", flush=True)
        return None
    return cert, key


def start_https(port, handler, ips):
    paths = ensure_cert(ips)
    if not paths:
        print("Sin OpenSSL: la demo con teléfono no tendrá HTTPS (el GPS del móvil no funcionará).", flush=True)
        return None
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(*paths)
    try:
        httpd = Server(("", port), handler)
    except OSError as e:
        print(f"No se pudo abrir el puerto HTTPS {port}: {e}", flush=True)
        return None
    # El handshake se hace en el hilo de cada petición, no en el bucle que acepta conexiones.
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True, do_handshake_on_connect=False)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


# ---------- Túnel público con cloudflared ----------
_JOBS = []  # handles que mantienen viva la asociación proceso hijo <-> servidor


def kill_with_parent(proc):
    """En Windows mete el proceso en un Job que el sistema cierra (y lo mata) al morir el servidor."""
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes

        class BASIC(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                        ("SchedulingClass", wintypes.DWORD)]

        class EXTENDED(ctypes.Structure):
            _fields_ = [("Basic", BASIC), ("Io", ctypes.c_uint64 * 6), ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
        k32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
        job = k32.CreateJobObjectW(None, None)
        info = EXTENDED()
        info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
        k32.AssignProcessToJobObject(job, int(proc._handle))  # type: ignore[attr-defined]
        _JOBS.append(job)
    except Exception:  # noqa: BLE001 - si falla, queda el atexit
        pass


def find_cloudflared():
    local = os.path.join(ROOT, "tools", "bin", "cloudflared.exe" if os.name == "nt" else "cloudflared")
    return local if os.path.isfile(local) else shutil.which("cloudflared")


def start_tunnel(port):
    exe = find_cloudflared()
    if not exe:
        TUNNEL["state"] = "error"
        print("Túnel: no se encuentra cloudflared (tools/bin/cloudflared.exe).", flush=True)
        return
    TUNNEL["state"] = "starting"
    proc = subprocess.Popen(
        # Protocolo automático: QUIC y, si falla, HTTP/2. En redes que interceptan TLS (antivirus,
        # firewalls de campus) uno de los dos suele fallar, así que no se fuerza ninguno.
        [exe, "tunnel", "--no-autoupdate", "--url", f"http://localhost:{port}"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    kill_with_parent(proc)
    atexit.register(proc.terminate)
    url_re = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")

    def watch():
        assert proc.stderr is not None
        for line in proc.stderr:
            if " ERR " in line:
                print(f"Túnel: {line.strip()[:200]}", flush=True)
            m = url_re.search(line)
            if m and not TUNNEL["url"]:
                TUNNEL["url"] = m.group(0)
            if TUNNEL["url"] and TUNNEL["state"] != "ready" and "Registered tunnel connection" in line:
                TUNNEL["state"] = "ready"
                print(f"Túnel listo: {TUNNEL['url']}/phone.html", flush=True)
        TUNNEL.update(state="error", url=None)
        print("Túnel cerrado (cloudflared ha terminado).", flush=True)

    threading.Thread(target=watch, daemon=True).start()


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]  # tildes correctas en consolas de Windows
    except (AttributeError, ValueError):
        pass
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    port = int(args[0]) if args else 8765
    https_port = int(args[1]) if len(args) > 1 else port + 1
    handler = partial(Handler, directory=ROOT)
    try:
        httpd = Server(("", port), handler)
    except OSError:
        print(f"El puerto {port} ya está en uso: probablemente hay otro tools/serve.py abierto. "
              f"Ciérralo (Ctrl+C en su terminal) o usa otro puerto: python tools/serve.py {port + 10}", flush=True)
        sys.exit(1)
    if "--no-tunnel" not in sys.argv:
        start_tunnel(port)
        if TUNNEL["state"] == "starting":
            print("Abriendo el túnel HTTPS para el móvil (en redes de campus puede tardar hasta un minuto)…", flush=True)
    ips = lan_ips()
    if start_https(https_port, handler, ips):
        CONFIG["https_port"] = https_port
    print(f"Jezero Route Planner en http://localhost:{port}", flush=True)
    if CONFIG["https_port"]:
        print(f"Demo con teléfono (HTTPS, red local): https://{ips[0]}:{https_port}/phone.html", flush=True)
    httpd.serve_forever()
