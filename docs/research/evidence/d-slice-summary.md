### pi

| task | arm | n | pass | tokenMed | tokenSum | inputMed | outputMed | cacheReadMed | cacheWriteMed | toolsMed | secMed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| t2 | A | 3 | 3 | 55718 | 164079 | 2898 | 2414 | 50016 | 0 | 9 | 33 |
| t2 | B | 3 | 3 | 66770 | 183602 | 3438 | 2684 | 60032 | 0 | 10 | 37 |
| t2 | D | 3 | 3 | 47308 | 163201 | 3702 | 2021 | 41152 | 0 | 8 | 28 |
| t4 | A | 3 | 3 | 108617 | 303553 | 7204 | 3649 | 97376 | 0 | 20 | 61 |
| t4 | B | 3 | 3 | 122629 | 384876 | 8135 | 4456 | 110400 | 0 | 22 | 72 |
| t4 | D | 3 | 3 | 118383 | 337241 | 7481 | 4163 | 107008 | 0 | 17 | 66 |

### claude

| task | arm | n | pass | tokenMed | tokenSum | inputMed | outputMed | cacheReadMed | cacheWriteMed | toolsMed | secMed |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| t2 | A | 2 | 2 | 302661 | 605322 | 0 | 14801 | 279424 | 8436 | 17.5 | 205 |
| t2 | B | 2 | 2 | 377109.5 | 754219 | 0 | 18694.5 | 346080 | 12335 | 20 | 259 |
| t2 | D | 2 | 2 | 159608 | 319216 | 0 | 8698 | 143056 | 7854 | 10.5 | 121 |
| t4 | A | 2 | 2 | 417866.5 | 835733 | 0 | 21988 | 375920 | 19958.5 | 30 | 317 |
| t4 | B | 2 | 1 | 314556.5 | 629113 | 0 | 18816 | 277568 | 18172.5 | 26.5 | 273 |
| t4 | D | 2 | 2 | 388571 | 777142 | 0 | 17916 | 353568 | 17087 | 26.5 | 260 |

### hypotheses

| hypothesis | result | note |
|---|---|---|
| H4a quality non-inferior | pass | D 10/10 vs B 9/10; no hard violations, no interventions |
| H4b flagged cost recovery | **fail** | Pi T2 pass (D/B 0.709); Claude T4 fail (D/B 1.235) |
| H4c no new cost | pass | Pi pooled D/B 0.887; Claude pooled D/B 0.789; no cell > 1.25×B |

Decision: D rejected as the uniform candidate; B remains the experimental candidate; no merge to main; Goal Protocol deletion remains provisional.
