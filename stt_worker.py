import sys
import json
import os
from vosk import Model, KaldiRecognizer

lang = sys.argv[1]
model_dir = sys.argv[2]

model_path = os.path.join(model_dir, lang)
if not os.path.exists(model_path):
    print(json.dumps({"error": f"Model for {lang} not found."}), flush=True)
    sys.exit(1)

# Suppress Vosk extraneous logging to stdout so we only get clean JSON back to Node
from vosk import SetLogLevel
SetLogLevel(-1)

model = Model(model_path)
rec = KaldiRecognizer(model, 16000)

print(json.dumps({"ready": True}), flush=True)

# Read from stdin continuously
while True:
    data = sys.stdin.buffer.read(4000)
    if not data:
        break
    if rec.AcceptWaveform(data):
        res = json.loads(rec.Result())
        if "text" in res and res["text"].strip():
            print(json.dumps({"text": res["text"]}), flush=True)
    else:
        res = json.loads(rec.PartialResult())
        if "partial" in res and res["partial"].strip():
            print(json.dumps({"partial": res["partial"]}), flush=True)
