| Prompt | Tool | Seconds, each run | Mean s | $ each run | Mean $ | Checks, each run | Passed |
|---|---|---|---|---|---|---|---|
| Space shooter | Jude Code fast | **44**, 45, 42 | 44 | **0.096**, 0.091, 0.080 | 0.089 | **2**, 9, 9 | 20/27 |
| Space shooter | Jude Code normal | 185, 115, **155** | 152 | 0.335, 0.220, **0.299** | 0.285 | 9, 2, **9** | 20/27 |
| Space shooter | Claude Code | 67, **50**, 49 | 55 | 0.180, **0.149**, 0.141 | 0.157 | 9, **9**, 9 | 27/27 |
| Space shooter | Codex | 38, 33, **37** | 36 | 0.087, 0.080, **0.080** | 0.082 | 9, 3, **2** | 14/27 |
| Ball pit | Jude Code fast | 44, 21, **38** | 34 | 0.089, 0.048, **0.080** | 0.073 | 10, 10, **10** | 30/33 |
| Ball pit | Jude Code normal | 194, **236**, 292 | 241 | 0.311, **0.375**, 0.449 | 0.378 | 11, **10**, 10 | 31/33 |
| Ball pit | Claude Code | 71, 50, **54** | 58 | 0.173, 0.147, **0.147** | 0.155 | 11, 10, **10** | 31/33 |
| Ball pit | Codex | **28**, 27, 32 | 29 | **0.074**, 0.071, 0.080 | 0.075 | **11**, 11, 11 | 33/33 |
| Solar system | Jude Code fast | 55, **44**, 42 | 47 | 0.103, **0.085**, 0.084 | 0.091 | 9, **9**, 9 | 27/27 |
| Solar system | Jude Code normal | 190, 263, **245** | 233 | 0.365, 0.460, **0.465** | 0.430 | 9, 9, **9** | 27/27 |
| Solar system | Claude Code | 84, 59, **67** | 70 | 0.196, 0.158, **0.175** | 0.177 | 9, 9, **9** | 27/27 |
| Solar system | Codex | 42, 35, **35** | 38 | 0.089, 0.083, **0.079** | 0.084 | 9, 9, **9** | 27/27 |
| Coffee shop dashboard | Jude Code fast | **97**, 102, 92 | 97 | **0.187**, 0.189, 0.185 | 0.187 | **10**, 6, 4 | 20/30 |
| Coffee shop dashboard | Jude Code normal | 335, 226, **288** | 283 | 0.549, 0.408, **0.531** | 0.496 | 10, 10, **10** | 30/30 |
| Coffee shop dashboard | Claude Code | **162**, 129, 222 | 171 | **0.344**, 0.296, 0.486 | 0.376 | **10**, 9, 9 | 28/30 |
| Coffee shop dashboard | Codex | 47, 41, **46** | 45 | 0.106, 0.097, **0.105** | 0.103 | 10, 10, **10** | 30/30 |
| Kaleidoscope drawing | Jude Code fast | 16, 14, **15** | 15 | 0.038, 0.035, **0.036** | 0.036 | 10, 10, **10** | 30/30 |
| Kaleidoscope drawing | Jude Code normal | **45**, 35, 46 | 42 | **0.084**, 0.070, 0.085 | 0.079 | **10**, 10, 10 | 30/30 |
| Kaleidoscope drawing | Claude Code | **25**, 28, 15 | 23 | **0.090**, 0.096, 0.076 | 0.087 | **10**, 10, 10 | 30/30 |
| Kaleidoscope drawing | Codex | 29, 19, **25** | 25 | 0.073, 0.058, **0.069** | 0.067 | 10, 10, **10** | 30/30 |
| Bakery landing page | Jude Code fast | **35**, 34, 37 | 35 | **0.071**, 0.071, 0.078 | 0.073 | **10**, 10, 10 | 30/30 |
| Bakery landing page | Jude Code normal | 82, **92**, 97 | 90 | 0.167, **0.187**, 0.203 | 0.185 | 10, **10**, 10 | 30/30 |
| Bakery landing page | Claude Code | 73, 58, **68** | 66 | 0.194, 0.156, **0.179** | 0.176 | 10, 10, **10** | 30/30 |
| Bakery landing page | Codex | 37, **36**, 34 | 36 | 0.080, **0.079**, 0.078 | 0.079 | 9, **10**, 9 | 28/30 |
| All six | Jude Code fast | | 45 | | 0.091 | | 157/177 |
| All six | Jude Code normal | | 174 | | 0.309 | | 168/177 |
| All six | Claude Code | | 74 | | 0.188 | | 173/177 |
| All six | Codex | | 35 | | 0.082 | | 162/177 |

Jude Code fast: lost
- Space shooter, checks, Claude Code: 20 against 27 of 27
- Space shooter, cost, Codex: $0.089 against $0.082, 1.08x
- Ball pit, checks, Claude Code: 30 against 31 of 33
- Ball pit, checks, Codex: 30 against 33 of 33
- Solar system, time, Codex: 47 s against 38 s, 1.25x
- Solar system, cost, Codex: $0.091 against $0.084, 1.08x
- Coffee shop dashboard, checks, Claude Code: 20 against 28 of 30
- Coffee shop dashboard, time, Codex: 97 s against 45 s, 2.16x
- Coffee shop dashboard, cost, Codex: $0.187 against $0.103, 1.82x
- Coffee shop dashboard, checks, Codex: 20 against 30 of 30

Jude Code fast: level
- Space shooter, time, Codex: 44 s against 36 s, 1.22x
- Ball pit, time, Codex: 34 s against 29 s, 1.19x
- Ball pit, cost, Codex: $0.073 against $0.075, 0.96x
- Solar system, checks, Claude Code: 27 against 27 of 27
- Solar system, checks, Codex: 27 against 27 of 27
- Kaleidoscope drawing, checks, Claude Code: 30 against 30 of 30
- Kaleidoscope drawing, checks, Codex: 30 against 30 of 30
- Bakery landing page, checks, Claude Code: 30 against 30 of 30
- Bakery landing page, time, Codex: 35 s against 36 s, 0.99x

Jude Code fast: won
- Space shooter, time, Claude Code: 44 s against 55 s, 0.79x
- Space shooter, cost, Claude Code: $0.089 against $0.157, 0.57x
- Space shooter, checks, Codex: 20 against 14 of 27
- Ball pit, time, Claude Code: 34 s against 58 s, 0.59x
- Ball pit, cost, Claude Code: $0.073 against $0.155, 0.47x
- Solar system, time, Claude Code: 47 s against 70 s, 0.67x
- Solar system, cost, Claude Code: $0.091 against $0.177, 0.51x
- Coffee shop dashboard, time, Claude Code: 97 s against 171 s, 0.57x
- Coffee shop dashboard, cost, Claude Code: $0.187 against $0.376, 0.50x
- Kaleidoscope drawing, time, Claude Code: 15 s against 23 s, 0.67x
- Kaleidoscope drawing, cost, Claude Code: $0.036 against $0.087, 0.41x
- Kaleidoscope drawing, time, Codex: 15 s against 25 s, 0.62x
- Kaleidoscope drawing, cost, Codex: $0.036 against $0.067, 0.54x
- Bakery landing page, time, Claude Code: 35 s against 66 s, 0.53x
- Bakery landing page, cost, Claude Code: $0.073 against $0.176, 0.41x
- Bakery landing page, cost, Codex: $0.073 against $0.079, 0.93x
- Bakery landing page, checks, Codex: 30 against 28 of 30

All six, Jude Code fast over Claude Code: time 0.62, cost 0.49, checks 157 against 173

All six, Jude Code fast over Codex: time 1.32, cost 1.12, checks 157 against 162

Jude Code normal: lost
- Space shooter, time, Claude Code: 152 s against 55 s, 2.75x
- Space shooter, cost, Claude Code: $0.285 against $0.157, 1.82x
- Space shooter, checks, Claude Code: 20 against 27 of 27
- Space shooter, time, Codex: 152 s against 36 s, 4.24x
- Space shooter, cost, Codex: $0.285 against $0.082, 3.45x
- Ball pit, time, Claude Code: 241 s against 58 s, 4.12x
- Ball pit, cost, Claude Code: $0.378 against $0.155, 2.43x
- Ball pit, time, Codex: 241 s against 29 s, 8.33x
- Ball pit, cost, Codex: $0.378 against $0.075, 5.02x
- Ball pit, checks, Codex: 31 against 33 of 33
- Solar system, time, Claude Code: 233 s against 70 s, 3.33x
- Solar system, cost, Claude Code: $0.430 against $0.177, 2.43x
- Solar system, time, Codex: 233 s against 38 s, 6.19x
- Solar system, cost, Codex: $0.430 against $0.084, 5.13x
- Coffee shop dashboard, time, Claude Code: 283 s against 171 s, 1.66x
- Coffee shop dashboard, cost, Claude Code: $0.496 against $0.376, 1.32x
- Coffee shop dashboard, time, Codex: 283 s against 45 s, 6.31x
- Coffee shop dashboard, cost, Codex: $0.496 against $0.103, 4.83x
- Kaleidoscope drawing, time, Claude Code: 42 s against 23 s, 1.86x
- Kaleidoscope drawing, time, Codex: 42 s against 25 s, 1.72x
- Kaleidoscope drawing, cost, Codex: $0.079 against $0.067, 1.19x
- Bakery landing page, time, Claude Code: 90 s against 66 s, 1.36x
- Bakery landing page, time, Codex: 90 s against 36 s, 2.54x
- Bakery landing page, cost, Codex: $0.185 against $0.079, 2.35x

Jude Code normal: level
- Ball pit, checks, Claude Code: 31 against 31 of 33
- Solar system, checks, Claude Code: 27 against 27 of 27
- Solar system, checks, Codex: 27 against 27 of 27
- Coffee shop dashboard, checks, Codex: 30 against 30 of 30
- Kaleidoscope drawing, checks, Claude Code: 30 against 30 of 30
- Kaleidoscope drawing, checks, Codex: 30 against 30 of 30
- Bakery landing page, cost, Claude Code: $0.185 against $0.176, 1.05x
- Bakery landing page, checks, Claude Code: 30 against 30 of 30

Jude Code normal: won
- Space shooter, checks, Codex: 20 against 14 of 27
- Coffee shop dashboard, checks, Claude Code: 30 against 28 of 30
- Kaleidoscope drawing, cost, Claude Code: $0.079 against $0.087, 0.91x
- Bakery landing page, checks, Codex: 30 against 28 of 30

All six, Jude Code normal over Claude Code: time 2.35, cost 1.64, checks 168 against 173

All six, Jude Code normal over Codex: time 5.02, cost 3.78, checks 168 against 162
