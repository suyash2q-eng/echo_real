const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const { v4: uuidv4 } = require('uuid');
// Fallback mapping for languages without dedicated Vosk models
const LANG_FALLBACK = {
    "mr": "hi",   // Marathi -> Hindi (closest available)
    "sa": "hi",   // Sanskrit -> Hindi (closest available)
    "en-in": "en-in",  // will fall back to "en" if en-in model missing
};

ffmpeg.setFfmpegPath(ffmpegStatic);

const app = express();
app.use(express.json());
app.use(express.static('static'));

const tempDir = path.join(__dirname, 'temp');
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir);

// Base directory for models
const BASE_MODEL_DIR = path.join(__dirname, '..', 'echomind', 'models');

// POST /api/tts
app.post('/api/tts', (req, res) => {
    const { text, voice, lang, speed, pitch, volume, style } = req.body;
    if (!text) return res.status(400).json({ detail: "Missing text" });

    const venvEdgeTts = path.join(__dirname, '..', 'echomind', 'venv', 'Scripts', 'edge-tts.exe');
    const edgeTtsCmd = fs.existsSync(venvEdgeTts) ? venvEdgeTts : 'edge-tts';
    
    const baseUuid = uuidv4();
    const mp3Path = path.join(tempDir, `${baseUuid}.mp3`);
    const wavPath = path.join(tempDir, `${baseUuid}.wav`);

    const args = ['--text', text, '--voice', voice, '--write-media', mp3Path];
    if (speed) args.push('--rate', speed);
    if (pitch) args.push('--pitch', pitch);
    if (volume) args.push('--volume', volume);

    const ttsProcess = spawn(edgeTtsCmd, args);
    
    ttsProcess.on('close', (code) => {
        if (code !== 0) {
            return res.status(500).json({ detail: "TTS generation failed" });
        }
        
        let command = ffmpeg(mp3Path).toFormat('wav');
        
        // Add style filters
        if (style === "Whispery") {
            command = command.audioFilters('aecho=0.8:0.88:6:0.4');
        } else if (style === "Dramatic") {
            command = command.audioFilters(['aecho=0.8:0.9:1000:0.3', 'highpass=f=200', 'lowpass=f=3000']);
        } else if (style === "Suspenseful") {
            command = command.audioFilters('aecho=0.8:0.9:500:0.5');
        }

        command.on('end', () => {
            try { fs.unlinkSync(mp3Path); } catch(e){}
            res.download(wavPath, 'audio.wav', () => {
                try { if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath); } catch(e){}
            });
        })
        .on('error', (err) => {
            console.error(err);
            res.status(500).json({ detail: "Audio conversion failed" });
        })
        .save(wavPath);
    });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

server.on('upgrade', (request, socket, head) => {
    if (request.url.startsWith('/api/stt/stream')) {
        wss.handleUpgrade(request, socket, head, (ws) => {
            wss.emit('connection', ws, request);
        });
    } else {
        socket.destroy();
    }
});

wss.on('connection', (ws, req) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const lang = url.searchParams.get('lang') || 'en';
    
    const pythonExe = path.join(__dirname, '..', 'echomind', 'venv', 'Scripts', 'python.exe');
    const workerScript = path.join(__dirname, 'stt_worker.py');
    
    // Spawn a python worker tied strictly to the echomind virtual environment!
    const pythonInterpreter = fs.existsSync(pythonExe) ? pythonExe : 'python';
    
    // Normalize lang code
    const effectiveLang = LANG_FALLBACK[lang] || lang;
    
    const sttWorker = spawn(pythonInterpreter, ['-u', workerScript, effectiveLang, BASE_MODEL_DIR]);

    sttWorker.stdout.on('data', (data) => {
        const lines = data.toString().trim().split('\n');
        for (const line of lines) {
            if (!line) continue;
            try {
                const parsed = JSON.parse(line);
                if (parsed.ready) return; // ignore ready signal
                if (parsed.error) {
                    ws.send(JSON.stringify({ text: `[Server Error: ${parsed.error}]` }));
                    ws.close();
                    return;
                }
                ws.send(JSON.stringify(parsed));
            } catch (e) {
                // If it's not JSON, it might be a Vosk loading log. Ignore.
            }
        }
    });

    ws.on('message', (data) => {
        if (sttWorker.stdin.writable) {
            sttWorker.stdin.write(data);
        }
    });

    ws.on('close', () => {
        sttWorker.kill();
    });
    
    sttWorker.on('exit', () => {
         try { ws.close(); } catch(e) {}
    });
});

const PORT = 3000; // Running on 3000 to avoid collision with port 8000
server.listen(PORT, () => {
    console.log(`Node.js EchoMind Server running on http://127.0.0.1:${PORT}`);
});
