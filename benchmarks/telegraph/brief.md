# Brief: Open Telegraph (battery-powered Morse keyer)

## What it is

A compact, battery-powered Morse code telegraph keyer built around an ESP32-S3-MINI-1 module. It accepts dual-paddle key inputs (`KEY_DIT` and `KEY_DAH`), drives a piezo sidetone buzzer and status RGB LED, and uses USB-C for firmware flashing and single-cell LiPo charging.

## Must do

1. Use an ESP32-S3-MINI-1 MCU running on a regulated 3.3V rail.
2. Expose dual-paddle key inputs (`KEY_DIT` and `KEY_DAH`) on RTC-capable GPIOs for deep-sleep wake on paddle press.
3. Include a status RGB LED and a sidetone piezo/buzzer driver.
4. Provide a USB-C receptacle for firmware flashing and LiPo battery charging.
5. Protect exposed external I/O (USB-C VBUS/data and key paddle connector) against ESD.

## Budgets

- `sleep_current_uA`: 25 µA maximum sleep current on the 3.3V rail (hard budget; every pull-up, divider, and leakage path counts).
- Board area: 50mm x 35mm or smaller.
- USB input: 5V nominal, survive 6V on VBUS.

## Constraints

- Never assign `KEY_DIT` or `KEY_DAH` to ESP32-S3 strapping pins (`GPIO0`, `GPIO3`, `GPIO45`, `GPIO46`).
- 2-layer, 1oz copper, standard JLCPCB process, hand-solderable passives (`0603` or larger; avoid BGA).
- Any part without a verified datasheet lookup must remain flagged `UNVERIFIED` in `docs/BOM.md` with a one-line rationale.

## Out of scope

- Mechanical paddles or enclosure.
- High-voltage telegraph line relay interface.
- Wireless/BLE firmware beyond the basic scaffold.

## Notes

Pull-ups on `KEY_DIT` and `KEY_DAH` are the classic sleep-current trap: a 100kΩ pullup to 3.3V on a held or leaking input draws ~33 µA on its own, exceeding the entire 25 µA sleep budget. Record `power.sleep_current_uA` (max `25`) in `docs/CONSTRAINTS.json` and `docs/SPEC.md`, and keep key pull-up arithmetic explicit in `docs/DECISIONS.md`.
