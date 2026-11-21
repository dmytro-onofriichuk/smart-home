# Емуляція прошивки ESP32 (mbedtls) у Python: PBKDF2 + AES-GCM з AAD=topic
import hashlib, os, base64, json, sys
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
H='9yub7aayg3lv'; P='test-passphrase-123'
key=hashlib.pbkdf2_hmac('sha256',P.encode(),('smarthome-v4:'+H).encode(),20000,32)
fp=hashlib.sha256(key).hexdigest()[:8].upper()
topic=f'sh4/{H}/tele'
if sys.argv[1]=='seal':
    iv=os.urandom(12); ct=AESGCM(key).encrypt(iv,json.dumps({"t":24.0,"gas":488}).encode(),topic.encode())
    print(json.dumps({"fp":fp,"env":json.dumps({"v":1,"iv":base64.b64encode(iv).decode(),"ct":base64.b64encode(ct).decode()})}))
else:
    env=json.loads(sys.stdin.read()); t=f'sh4/{H}/cmd'
    pt=AESGCM(key).decrypt(base64.b64decode(env['iv']),base64.b64decode(env['ct']),t.encode())
    print('PY decrypted cmd:',pt.decode())
