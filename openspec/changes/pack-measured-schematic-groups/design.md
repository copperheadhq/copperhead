# Fitting measured groups

## Decision

Keep existing wraps when they fit the smallest available sheet. Save the tight box sizes before optional edge alignment. Once the usual sheet shift is known, search smaller candidate papers first, then the current paper if necessary. A pin limits the search to that paper.

In the resolved group order, each later box must clear every previous box to its right or below it. The previous bottom-right corners, extended by the four-unit gutter, form a staircase. Every legal position can slide up and left to a step without obstructing any later placement. Searching those steps covers all ordered fits for the measured sizes. The title block rules out positions past both corner coordinates.

Compare complete fits by height, then width, taking the first tie in top-to-bottom search order. With eight groups there are at most 1 + 2! + … + 8! = 46,233 candidate positions across the search tree. The 50,000-position limit per paper bounds larger searches, which can miss a better fit. A failed search leaves the existing layout and diagnostics intact. When the next retry would have less than one grid unit of height left, stop re-tiling that sheet. Utilization uses the actual sheet area outside the frame margins and title strip, independent of retry reserves.

## Trade-offs

Preserving order excludes some permutations and keeps the search small. The guarantee applies to the measured boxes of one pass. Component orientation, wiring and internal group shape remain with the existing engine. An otherwise successful aligned wrap has priority over a fallback on the same paper in subsequent trials.
