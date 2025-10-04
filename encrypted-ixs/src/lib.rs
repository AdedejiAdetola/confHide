use arcis_imports::*;

#[encrypted]
mod circuits {
    use arcis_imports::*;

    // Minimum order size to prevent spam (adjustable based on token decimals)
    const MIN_ORDER_SIZE: u64 = 1000; // e.g., 0.001 tokens with 6 decimals

    #[derive(Copy, Clone)]
    pub struct Order {
        pub order_id: u128,
        pub price: u64,           // for market orders, set to 0 (buy) or u64::MAX (sell)
        pub quantity: u64,
        pub side: bool,           // true = buy, false = sell
        pub order_type: bool,     // true = limit order, false = market order
        pub trader_id: u128,
        pub timestamp: u64,
    }

    pub struct OrderBook {
        pub buy_orders: [Order; 100],
        pub buy_count: u8,
        pub sell_orders: [Order; 100],
        pub sell_count: u8,
        pub next_order_id: u128,
    }

    #[derive(Copy, Clone)]
    pub struct Trade {
        pub buyer_id: u128,
        pub seller_id: u128,
        pub price: u64,
        pub quantity: u64,
        pub timestamp: u64,
    }

    pub struct MatchResult {
        pub trades: [Trade; 20],
        pub trade_count: u8,
        pub order_book: OrderBook,
    }

    impl Order {
        pub fn new() -> Self {
            Order {
                order_id: 0,
                price: 0,
                quantity: 0,
                side: false,
                order_type: true,  // default to limit order
                trader_id: 0,
                timestamp: 0,
            }
        }

        /// Check if this is a market order
        pub fn is_market_order(&self) -> bool {
            !self.order_type
        }

        /// Check if this is a limit order
        pub fn is_limit_order(&self) -> bool {
            self.order_type
        }
    }

    impl Trade {
        pub fn new() -> Self {
            Trade {
                buyer_id: 0,
                seller_id: 0,
                price: 0,
                quantity: 0,
                timestamp: 0,
            }
        }
    }

    impl OrderBook {
        pub fn new() -> Self {
            OrderBook {
                buy_orders: [Order::new(); 100],
                buy_count: 0,
                sell_orders: [Order::new(); 100],
                sell_count: 0,
                next_order_id: 1,
            }
        }

        fn add_buy_order(&mut self, mut order: Order) -> bool {
            let can_add = self.buy_count < 100;
            if can_add {
                order.order_id = self.next_order_id;
                self.next_order_id += 1;
                let idx = self.buy_count as usize;
                self.buy_orders[idx] = order;
                self.buy_count += 1;
            }
            can_add
        }

        fn add_sell_order(&mut self, mut order: Order) -> bool {
            let can_add = self.sell_count < 100;
            if can_add {
                order.order_id = self.next_order_id;
                self.next_order_id += 1;
                let idx = self.sell_count as usize;
                self.sell_orders[idx] = order;
                self.sell_count += 1;
            }
            can_add
        }

        fn cancel_order(&mut self, order_id: u128, trader_id: u128) -> bool {
            let mut found = false;

            // Try to find and remove the order from buy orders
            // Must use constant loop bounds for MPC compilation
            for i in 0..100 {
                let idx = i as usize;
                let order_exists = i < self.buy_count;
                let is_target = self.buy_orders[idx].order_id == order_id && self.buy_orders[idx].trader_id == trader_id;

                if order_exists && is_target && !found {
                    // Shift remaining orders left to fill the gap
                    for j in i..99 {
                        let j_idx = j as usize;
                        self.buy_orders[j_idx] = self.buy_orders[j_idx + 1];
                    }
                    self.buy_count -= 1;
                    found = true;
                }
            }

            // Try to find and remove the order from sell orders if not found in buy orders
            for i in 0..100 {
                let idx = i as usize;
                let order_exists = i < self.sell_count;
                let is_target = self.sell_orders[idx].order_id == order_id && self.sell_orders[idx].trader_id == trader_id;

                if order_exists && is_target && !found {
                    // Shift remaining orders left to fill the gap
                    for j in i..99 {
                        let j_idx = j as usize;
                        self.sell_orders[j_idx] = self.sell_orders[j_idx + 1];
                    }
                    self.sell_count -= 1;
                    found = true;
                }
            }

            found
        }
    }

    /// Initialize an empty order book
    #[instruction]
    pub fn init_order_book(mxe: Mxe) -> Enc<Mxe, OrderBook> {
        let order_book = OrderBook::new();
        mxe.from_arcis(order_book)
    }

    #[instruction]
    pub fn submit_order(
        order_ctxt: Enc<Shared, Order>,
        book_ctxt: Enc<Mxe, OrderBook>,
    ) -> Enc<Mxe, OrderBook> {
        let order = order_ctxt.to_arcis();
        let mut book = book_ctxt.to_arcis();

        // Validate minimum order size to prevent spam
        // Note: In production, this check happens inside MPC, so it remains private
        let is_valid_size = order.quantity >= MIN_ORDER_SIZE;

        // Only add order if it meets minimum size requirement
        let _success = if is_valid_size {
            if order.side {
                book.add_buy_order(order)
            } else {
                book.add_sell_order(order)
            }
        } else {
            false // Order rejected for being too small
        };

        book_ctxt.owner.from_arcis(book)
    }

    #[instruction]
    pub fn cancel_order(
        order_id: Enc<Shared, u128>,
        trader_id: Enc<Shared, u128>,
        book_ctxt: Enc<Mxe, OrderBook>,
    ) -> Enc<Mxe, OrderBook> {
        let order_id_val = order_id.to_arcis();
        let trader_id_val = trader_id.to_arcis();
        let mut book = book_ctxt.to_arcis();

        let _cancelled = book.cancel_order(order_id_val, trader_id_val);

        book_ctxt.owner.from_arcis(book)
    }

    /// Find the index of the sell order with the lowest price (best for buyers)
    /// Uses price-time priority: best price first, then earliest timestamp
    fn find_best_sell(
        sell_orders: &[Order; 100],
        sell_count: u8,
        sell_filled: &[bool; 100],
    ) -> (u8, u64) {
        let mut best_idx = 255u8; // sentinel value meaning "not found"
        let mut best_price = u64::MAX;
        let mut best_timestamp = u64::MAX;

        for i in 0..100 {
            let is_available = i < sell_count &&
                             !sell_filled[i as usize] &&
                             sell_orders[i as usize].quantity > 0;

            if is_available {
                let current_price = sell_orders[i as usize].price;
                let current_timestamp = sell_orders[i as usize].timestamp;

                // Better if: lower price, OR same price but earlier timestamp
                let is_better_price = current_price < best_price;
                let is_same_price_earlier = current_price == best_price && current_timestamp < best_timestamp;

                if is_better_price || is_same_price_earlier {
                    best_idx = i;
                    best_price = current_price;
                    best_timestamp = current_timestamp;
                }
            }
        }

        (best_idx, best_price)
    }

    /// Find the index of the buy order with the highest price (best for sellers)
    /// Uses price-time priority: best price first, then earliest timestamp
    fn find_best_buy(
        buy_orders: &[Order; 100],
        buy_count: u8,
        buy_filled: &[bool; 100],
    ) -> (u8, u64) {
        let mut best_idx = 255u8; // sentinel value meaning "not found"
        let mut best_price = 0u64;
        let mut best_timestamp = u64::MAX;

        for i in 0..100 {
            let is_available = i < buy_count &&
                             !buy_filled[i as usize] &&
                             buy_orders[i as usize].quantity > 0;

            if is_available {
                let current_price = buy_orders[i as usize].price;
                let current_timestamp = buy_orders[i as usize].timestamp;

                // Better if: higher price, OR same price but earlier timestamp
                let is_better_price = current_price > best_price;
                let is_same_price_earlier = current_price == best_price && current_timestamp < best_timestamp;

                if is_better_price || is_same_price_earlier {
                    best_idx = i;
                    best_price = current_price;
                    best_timestamp = current_timestamp;
                }
            }
        }

        (best_idx, best_price)
    }

    /// Helper function to remove filled orders and compact the order arrays
    fn compact_orders(book: &mut OrderBook, buy_filled: &[bool; 100], sell_filled: &[bool; 100]) {
        // Compact buy orders - remove filled orders and shift remaining ones
        let mut write_idx = 0u8;
        for read_idx in 0..100 {
            let should_keep = read_idx < book.buy_count &&
                             !buy_filled[read_idx as usize] &&
                             book.buy_orders[read_idx as usize].quantity > 0;

            if should_keep {
                if write_idx != read_idx {
                    book.buy_orders[write_idx as usize] = book.buy_orders[read_idx as usize];
                }
                write_idx += 1;
            }
        }
        book.buy_count = write_idx;

        // Compact sell orders - remove filled orders and shift remaining ones
        write_idx = 0;
        for read_idx in 0..100 {
            let should_keep = read_idx < book.sell_count &&
                             !sell_filled[read_idx as usize] &&
                             book.sell_orders[read_idx as usize].quantity > 0;

            if should_keep {
                if write_idx != read_idx {
                    book.sell_orders[write_idx as usize] = book.sell_orders[read_idx as usize];
                }
                write_idx += 1;
            }
        }
        book.sell_count = write_idx;
    }

    #[instruction]
    pub fn match_orders(
        book_ctxt: Enc<Mxe, OrderBook>,
        timestamp: u64,
    ) -> Enc<Mxe, MatchResult> {
        let mut book = book_ctxt.to_arcis();
        let mut trades = [Trade::new(); 20];
        let mut trade_count = 0u8;

        // Track which orders have been fully filled
        let mut buy_filled = [false; 100];
        let mut sell_filled = [false; 100];

        // PHASE 1: Process MARKET ORDERS with best-price priority
        // Market buys match with LOWEST priced sells first
        // Use fixed iteration count instead of while loop (MPC constraint)
        for buy_idx in 0..100 {
            let should_process = buy_idx < book.buy_count && trade_count < 20;

            if should_process {
                let mut buy_order = book.buy_orders[buy_idx as usize];
                let is_market = buy_order.is_market_order();
                let is_active = !buy_filled[buy_idx as usize] && buy_order.quantity > 0;

                if is_market && is_active {
                    // Try to match up to 10 times (allows partial fills across multiple sells)
                    for _match_attempt in 0..10 {
                        let can_continue = buy_order.quantity > 0 && trade_count < 20;

                        if can_continue {
                            // Find the best (lowest) priced sell order
                            let (best_sell_idx, best_price) = find_best_sell(
                                &book.sell_orders,
                                book.sell_count,
                                &sell_filled,
                            );

                            // Check if a valid sell was found
                            let found_match = best_sell_idx != 255;

                            if found_match {
                                let mut sell_order = book.sell_orders[best_sell_idx as usize];

                                // Self-trade prevention: skip if same trader
                                let is_self_trade = buy_order.trader_id == sell_order.trader_id;

                                if !is_self_trade {
                                    // Execute trade at the best available price
                                    let trade_quantity = if buy_order.quantity < sell_order.quantity {
                                        buy_order.quantity
                                    } else {
                                        sell_order.quantity
                                    };

                                    trades[trade_count as usize] = Trade {
                                        buyer_id: buy_order.trader_id,
                                        seller_id: sell_order.trader_id,
                                        price: best_price,
                                        quantity: trade_quantity,
                                        timestamp,
                                    };
                                    trade_count += 1;

                                    // Update quantities
                                    buy_order.quantity -= trade_quantity;
                                    sell_order.quantity -= trade_quantity;

                                    // Mark as filled if quantity reaches zero
                                    if buy_order.quantity == 0 {
                                        buy_filled[buy_idx as usize] = true;
                                    }
                                    if sell_order.quantity == 0 {
                                        sell_filled[best_sell_idx as usize] = true;
                                    }

                                    // Write back updated orders
                                    book.buy_orders[buy_idx as usize] = buy_order;
                                    book.sell_orders[best_sell_idx as usize] = sell_order;
                                } else {
                                    // Self-trade detected, mark this sell as temporarily unavailable
                                    // by marking it filled (will be compacted later)
                                    sell_filled[best_sell_idx as usize] = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        // Market sells match with HIGHEST priced buys first
        for sell_idx in 0..100 {
            let should_process = sell_idx < book.sell_count && trade_count < 20;

            if should_process {
                let mut sell_order = book.sell_orders[sell_idx as usize];
                let is_market = sell_order.is_market_order();
                let is_active = !sell_filled[sell_idx as usize] && sell_order.quantity > 0;

                if is_market && is_active {
                    // Try to match up to 10 times (allows partial fills across multiple buys)
                    for _match_attempt in 0..10 {
                        let can_continue = sell_order.quantity > 0 && trade_count < 20;

                        if can_continue {
                            // Find the best (highest) priced buy order
                            let (best_buy_idx, best_price) = find_best_buy(
                                &book.buy_orders,
                                book.buy_count,
                                &buy_filled,
                            );

                            // Check if a valid buy was found
                            let found_match = best_buy_idx != 255;

                            if found_match {
                                let mut buy_order = book.buy_orders[best_buy_idx as usize];

                                // Self-trade prevention: skip if same trader
                                let is_self_trade = sell_order.trader_id == buy_order.trader_id;

                                if !is_self_trade {
                                    // Execute trade at the best available price
                                    let trade_quantity = if sell_order.quantity < buy_order.quantity {
                                        sell_order.quantity
                                    } else {
                                        buy_order.quantity
                                    };

                                    trades[trade_count as usize] = Trade {
                                        buyer_id: buy_order.trader_id,
                                        seller_id: sell_order.trader_id,
                                        price: best_price,
                                        quantity: trade_quantity,
                                        timestamp,
                                    };
                                    trade_count += 1;

                                    // Update quantities
                                    sell_order.quantity -= trade_quantity;
                                    buy_order.quantity -= trade_quantity;

                                    // Mark as filled if quantity reaches zero
                                    if sell_order.quantity == 0 {
                                        sell_filled[sell_idx as usize] = true;
                                    }
                                    if buy_order.quantity == 0 {
                                        buy_filled[best_buy_idx as usize] = true;
                                    }

                                    // Write back updated orders
                                    book.sell_orders[sell_idx as usize] = sell_order;
                                    book.buy_orders[best_buy_idx as usize] = buy_order;
                                } else {
                                    // Self-trade detected, mark this buy as temporarily unavailable
                                    buy_filled[best_buy_idx as usize] = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        // PHASE 2: Process LIMIT ORDERS with best-price priority
        // Limit orders only match if prices cross (buy >= sell)
        for buy_idx in 0..100 {
            let should_process_buy = buy_idx < book.buy_count && trade_count < 20;

            if should_process_buy {
                let mut buy_order = book.buy_orders[buy_idx as usize];
                let is_limit = buy_order.is_limit_order();
                let buy_is_active = !buy_filled[buy_idx as usize] && buy_order.quantity > 0;

                // Only process LIMIT orders (market orders already matched in Phase 1)
                if is_limit && buy_is_active {
                    // Try to match up to 10 times (allows matching across multiple sells)
                    for _match_attempt in 0..10 {
                        let can_continue = buy_order.quantity > 0 && trade_count < 20;

                        if can_continue {
                            // Find the best (lowest) priced LIMIT sell that crosses with this buy
                            let mut best_sell_idx = 255u8;
                            let mut best_price = u64::MAX;

                            for i in 0..100 {
                                let is_available = i < book.sell_count &&
                                                 !sell_filled[i as usize] &&
                                                 book.sell_orders[i as usize].quantity > 0;

                                if is_available {
                                    let sell_order = book.sell_orders[i as usize];
                                    let is_limit_sell = sell_order.is_limit_order();
                                    let prices_cross = buy_order.price >= sell_order.price;

                                    // Only match limit orders where prices cross
                                    if is_limit_sell && prices_cross {
                                        let is_better_price = sell_order.price < best_price;

                                        if is_better_price {
                                            best_sell_idx = i;
                                            best_price = sell_order.price;
                                        }
                                    }
                                }
                            }

                            // If found a matching sell, execute trade
                            let found_match = best_sell_idx != 255;

                            if found_match {
                                let mut sell_order = book.sell_orders[best_sell_idx as usize];

                                // Self-trade prevention: skip if same trader
                                let is_self_trade = buy_order.trader_id == sell_order.trader_id;

                                if !is_self_trade {
                                    let trade_quantity = if buy_order.quantity < sell_order.quantity {
                                        buy_order.quantity
                                    } else {
                                        sell_order.quantity
                                    };

                                    // Use sell price (price improvement for buyer)
                                    trades[trade_count as usize] = Trade {
                                        buyer_id: buy_order.trader_id,
                                        seller_id: sell_order.trader_id,
                                        price: best_price,
                                        quantity: trade_quantity,
                                        timestamp,
                                    };
                                    trade_count += 1;

                                    // Update quantities
                                    buy_order.quantity -= trade_quantity;
                                    sell_order.quantity -= trade_quantity;

                                    // Mark as filled if quantity reaches zero
                                    if buy_order.quantity == 0 {
                                        buy_filled[buy_idx as usize] = true;
                                    }
                                    if sell_order.quantity == 0 {
                                        sell_filled[best_sell_idx as usize] = true;
                                    }

                                    // Write back updated orders
                                    book.buy_orders[buy_idx as usize] = buy_order;
                                    book.sell_orders[best_sell_idx as usize] = sell_order;
                                } else {
                                    // Self-trade detected, mark this sell as temporarily unavailable
                                    sell_filled[best_sell_idx as usize] = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        // Remove filled orders from the book and compact arrays
        compact_orders(&mut book, &buy_filled, &sell_filled);

        let result = MatchResult {
            trades,
            trade_count,
            order_book: book,
        };

        book_ctxt.owner.from_arcis(result)
    }
}