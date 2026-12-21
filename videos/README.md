# videos/

Put the experiment videos here (they are not included in this repository).
실험 영상은 저장소에 포함되어 있지 않습니다. 아래 파일명으로 이 폴더에 넣으세요.

| File | Purpose |
|---|---|
| `pretest_1m.mp4` | Camera/audio check clip (~10 s) / 카메라·소리 점검 영상 |
| `main_1m.mp4` | Main stimulus (5–10 min) / 본 영상 |

File names are set in `config.js` → `video`. Recommended encoding (720p, ~1 Mbps, H.264 + AAC):

```
ffmpeg -i input.mp4 -vf scale=-2:720 -c:v libx264 -preset medium -crf 26 -maxrate 1000k -bufsize 2000k -pix_fmt yuv420p -c:a aac -b:a 96k -ac 2 -movflags +faststart videos/main_1m.mp4
```
