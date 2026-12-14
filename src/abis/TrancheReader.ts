export const TrancheReaderAbi = [
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "uint8",
        "name": "outcomeId",
        "type": "uint8"
      },
      {
        "internalType": "uint256",
        "name": "usdcAmount",
        "type": "uint256"
      },
      {
        "internalType": "uint256[]",
        "name": "orderIds",
        "type": "uint256[]"
      },
      {
        "internalType": "address",
        "name": "user",
        "type": "address"
      }
    ],
    "name": "estimateSharesOut",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "totalShares",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      }
    ],
    "name": "getAllOutcomes",
    "outputs": [
      {
        "components": [
          {
            "internalType": "uint8",
            "name": "outcomeId",
            "type": "uint8"
          },
          {
            "internalType": "string",
            "name": "name",
            "type": "string"
          },
          {
            "internalType": "uint256",
            "name": "virtualReserve",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "totalCost",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "circulatingShares",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "pricePerShare",
            "type": "uint256"
          },
          {
            "internalType": "uint256",
            "name": "probability",
            "type": "uint256"
          },
          {
            "internalType": "bool",
            "name": "hasWon",
            "type": "bool"
          }
        ],
        "internalType": "struct TrancheReader.OutcomeInfo[]",
        "name": "infos",
        "type": "tuple[]"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "user",
        "type": "address"
      }
    ],
    "name": "getAllUserShares",
    "outputs": [
      {
        "internalType": "uint256[]",
        "name": "shares",
        "type": "uint256[]"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "address[]",
        "name": "users",
        "type": "address[]"
      },
      {
        "internalType": "uint8[]",
        "name": "outcomeIds",
        "type": "uint8[]"
      }
    ],
    "name": "getUserSharesBatch",
    "outputs": [
      {
        "internalType": "uint256[]",
        "name": "shares",
        "type": "uint256[]"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "uint8",
        "name": "outcomeId",
        "type": "uint8"
      },
      {
        "internalType": "uint256",
        "name": "usdcAmount",
        "type": "uint256"
      },
      {
        "internalType": "uint256[]",
        "name": "orderIds",
        "type": "uint256[]"
      },
      {
        "internalType": "address",
        "name": "user",
        "type": "address"
      }
    ],
    "name": "potentialPayout",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "sharesAfter",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "lowTokens",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "highTokens",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "lowUsdb",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "highUsdb",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "inputToken",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "minter",
        "type": "address"
      }
    ],
    "name": "quoteMintSet",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "tokens",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "fee",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "fraction",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "spotValue",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "user",
        "type": "address"
      }
    ],
    "name": "quoteRedeemUSDB",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "tokenPayout",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "usdbPayout",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "fraction",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "user",
        "type": "address"
      }
    ],
    "name": "quoteReturnSet",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "tokens",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "fee",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "waived",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "pairOut",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "uint8[]",
        "name": "ranking",
        "type": "uint8[]"
      },
      {
        "internalType": "uint256",
        "name": "tieMask",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "user",
        "type": "address"
      }
    ],
    "name": "quoteScenarioUSDB",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "tokenPayout",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "usdbPayout",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "uint8",
        "name": "outcomeId",
        "type": "uint8"
      },
      {
        "internalType": "address",
        "name": "inputToken",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "inputAmount",
        "type": "uint256"
      },
      {
        "internalType": "address",
        "name": "buyer",
        "type": "address"
      }
    ],
    "name": "quoteShares",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "sharesOut",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "netToken",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "main",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "n",
        "type": "uint256"
      }
    ],
    "name": "sizesFor",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "unit",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "seedStep",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "minBet",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "perOutcome",
        "type": "uint256"
      },
      {
        "internalType": "uint256",
        "name": "totalPool",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  },
  {
    "inputs": [
      {
        "internalType": "address",
        "name": "host",
        "type": "address"
      },
      {
        "internalType": "address",
        "name": "marketToken",
        "type": "address"
      },
      {
        "internalType": "uint256",
        "name": "amount",
        "type": "uint256"
      }
    ],
    "name": "valueInUsdb",
    "outputs": [
      {
        "internalType": "uint256",
        "name": "",
        "type": "uint256"
      }
    ],
    "stateMutability": "view",
    "type": "function"
  }
] as const;
