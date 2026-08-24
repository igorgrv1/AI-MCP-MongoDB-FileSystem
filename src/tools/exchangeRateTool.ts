import { tool } from "@langchain/core/tools";
import { z } from 'zod/v3';

/**
 * Example of an internal tool that calls an external API.
 *
 * Uses the free Open Exchange Rates API (no auth required):
 * https://open.er-api.com/v6/latest/{baseCurrency}
 *
 * The LLM can call this tool whenever it needs to convert between currencies
 * or look up an exchange rate, e.g.:
 *   "What is the exchange rate from USD to BRL?"
 *   "Convert 150 EUR to JPY"
 */
export function getExchangeRateTool() {
    return tool(
        async ({ baseCurrency, targetCurrency }) => {
            console.log(`[getExchangeRateTool] fetching rate: ${baseCurrency} → ${targetCurrency}`);

            const response = await fetch(`https://open.er-api.com/v6/latest/${baseCurrency}`);

            if (!response.ok) {
                throw new Error(`Exchange rate API error: ${response.status} ${response.statusText}`);
            }

            const data = await response.json() as {
                result: string;
                rates: Record<string, number>;
            };

            if (data.result !== 'success') {
                throw new Error(`Exchange rate API returned an unsuccessful result`);
            }

            const rate = data.rates[targetCurrency.toUpperCase()];

            if (rate === undefined) {
                throw new Error(`Currency not found: ${targetCurrency}`);
            }

            console.log(`[getExchangeRateTool] 1 ${baseCurrency} = ${rate} ${targetCurrency}`);

            return JSON.stringify({
                baseCurrency: baseCurrency.toUpperCase(),
                targetCurrency: targetCurrency.toUpperCase(),
                rate,
            });
        },
        {
            name: 'get_exchange_rate',
            description: 'Fetches the current exchange rate between two currencies. Use this when the user asks about currency conversion or exchange rates.',
            schema: z.object({
                baseCurrency: z.string().describe(
                    'The source currency code (e.g. "USD", "EUR", "BRL")'
                ),
                targetCurrency: z.string().describe(
                    'The target currency code to convert to (e.g. "BRL", "JPY", "GBP")'
                ),
            })
        }
    );
}
