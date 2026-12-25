## ADDED Requirements

### Requirement: Final placement clears the title block when space permits

On pinned paper, the engine SHALL try moving a centered drawing away from the title block by whole grid units before re-tiling. It SHALL accept a shift only when all drawn boxes and their text remain inside the frame and clear of the title block. If a box still overflows after placement, the retry SHALL reserve space on the overflowing axis. A title block overflow SHALL reserve height.

#### Scenario: Wrapped groups use the space beside the title block

- **WHEN** a pinned sheet has room for the drawn groups but the centered placement crosses into the title block
- **THEN** the engine shifts the drawing to a clear position inside the frame when such a shift is available, keeping the pinned paper and group geometry
