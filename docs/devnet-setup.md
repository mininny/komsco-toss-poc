# toss-0 데브넷 접속 정보

| 항목       | 값                                          |
| ---------- | ------------------------------------------- |
| RPC        | `https://toss-0.optimism.io/rpc`            |
| 익스플로러 | `https://toss-0.blockexplorer.optimism.io/` |
| 가스 토큰  | ETH                                         |

시퀀서는 아래 니모닉의 앞 10개 지갑에서 온 트랜잭션만 받습니다.

```
test test test test test test test test test test test junk
```

```
0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
0x70997970C51812dc3A010C7d01b50e0d17dc79C8
0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
0x90F79bf6EB2c4f870365E785982E1f101E93b906
0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc
0x976EA74026E726554dB657fA54763abd0C3a0aa9
0x14dC79964da2C08b23698B3D3cc7Ca32193d9955
0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f
0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
```

이 PoC가 실제로 제출에 쓰는 계정은 idx 0–5 여섯 개입니다.
[`devnet-pb-deployment.md`](devnet-pb-deployment.md) 참고.
