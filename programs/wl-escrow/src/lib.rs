use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{self, Mint, TokenAccount, TokenInterface, CloseAccount},
};

declare_id!("9ip7pDxZe45kck5ZBTFu8q7HZa51g1v11bvnGpZhEhJZ");

#[program]
pub mod wl_escrow {
    use super::*;

    /// Anyone creates a listing: "I'm selling WL" or "I want to buy WL"
    pub fn list(ctx: Context<List>, amount: u64, role: Role, id: u64) -> Result<()> {
        let escrow = &mut ctx.accounts.escrow;
        escrow.maker = ctx.accounts.maker.key();
        escrow.mint = ctx.accounts.mint.key();
        escrow.amount = amount;
        escrow.id = id;
        escrow.role = role;
        escrow.taker = Pubkey::default();
        escrow.status = Status::Open;
        escrow.bump = ctx.bumps.escrow;
        Ok(())
    }

    /// Buyer locks payment in escrow (buyer always pays, no matter who listed)
    pub fn lock(ctx: Context<Lock>) -> Result<()> {
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.status == Status::Open, Error::NotOpen);
        
        escrow.taker = ctx.accounts.taker.key();
        escrow.status = Status::Locked;

        let amount = escrow.amount;
        let decimals = ctx.accounts.mint.decimals;

        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                token_interface::TransferChecked {
                    from: ctx.accounts.taker_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.taker.to_account_info(),
                },
            ),
            amount,
            decimals,
        )?;

        Ok(())
    }

    /// Buyer confirms delivery → payment released to seller
    pub fn confirm(ctx: Context<Confirm>) -> Result<()> {
        let escrow = &ctx.accounts.escrow;
        require!(escrow.status == Status::Locked, Error::NotLocked);
        
        let buyer = match escrow.role {
            Role::Seller => escrow.taker,
            Role::Buyer => escrow.maker,
        };
        require!(ctx.accounts.signer.key() == buyer, Error::NotBuyer);

        let amount = escrow.amount;
        let bump = escrow.bump;
        let decimals = ctx.accounts.mint.decimals;

        let id_bytes = escrow.id.to_le_bytes();
        let seeds: &[&[u8]] = &[b"wl-escrow", escrow.maker.as_ref(), &id_bytes, &[bump]];
        let signer_seeds = &[&seeds[..]];

        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token_interface::TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.seller_ata.to_account_info(),
                    authority: ctx.accounts.escrow.to_account_info(),
                },
                signer_seeds,
            ),
            amount,
            decimals,
        )?;

        token_interface::close_account(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                CloseAccount {
                    account: ctx.accounts.vault.to_account_info(),
                    destination: ctx.accounts.signer.to_account_info(),
                    authority: ctx.accounts.escrow.to_account_info(),
                },
                signer_seeds,
            ),
        )?;

        Ok(())
    }

    /// Buyer disputes → payment returned to buyer
    pub fn dispute(ctx: Context<Dispute>) -> Result<()> {
        let escrow = &ctx.accounts.escrow;
        require!(escrow.status == Status::Locked, Error::NotLocked);

        let buyer = match escrow.role {
            Role::Seller => escrow.taker,
            Role::Buyer => escrow.maker,
        };
        require!(ctx.accounts.signer.key() == buyer, Error::NotBuyer);

        let amount = escrow.amount;
        let bump = escrow.bump;
        let decimals = ctx.accounts.mint.decimals;

        let id_bytes = escrow.id.to_le_bytes();
        let seeds: &[&[u8]] = &[b"wl-escrow", escrow.maker.as_ref(), &id_bytes, &[bump]];
        let signer_seeds = &[&seeds[..]];

        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token_interface::TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.buyer_ata.to_account_info(),
                    authority: ctx.accounts.escrow.to_account_info(),
                },
                signer_seeds,
            ),
            amount,
            decimals,
        )?;

        token_interface::close_account(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                CloseAccount {
                    account: ctx.accounts.vault.to_account_info(),
                    destination: ctx.accounts.signer.to_account_info(),
                    authority: ctx.accounts.escrow.to_account_info(),
                },
                signer_seeds,
            ),
        )?;

        Ok(())
    }

    /// Maker cancels listing if no one has locked yet
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        let escrow = &ctx.accounts.escrow;
        require!(escrow.status == Status::Open, Error::AlreadyLocked);
        require!(ctx.accounts.maker.key() == escrow.maker, Error::NotMaker);
        Ok(())
    }
}

// ============ STATUS ============
#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum Status {
    Open,
    Locked,
}

// ============ ROLE ============
#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub enum Role {
    Seller,
    Buyer,
}

// ============ ACCOUNT ============
#[account]
pub struct WlEscrow {
    pub maker: Pubkey,
    pub taker: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub id: u64,
    pub role: Role,
    pub status: Status,
    pub bump: u8,
}

// ============ ERRORS ============
#[error_code]
pub enum Error {
    #[msg("Only the buyer can perform this action")]
    NotBuyer,
    #[msg("Only the maker can perform this action")]
    NotMaker,
    #[msg("Escrow is not in Locked status")]
    NotLocked,
    #[msg("Escrow is not in Open status")]
    NotOpen,
    #[msg("Escrow is already locked")]
    AlreadyLocked,
}

// ============ ACCOUNT CONTEXTS ============

#[derive(Accounts)]
#[instruction(amount: u64, role: Role, id: u64)]
pub struct List<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        init_if_needed,
        payer = maker,
        associated_token::mint = mint,
        associated_token::authority = escrow,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    #[account(
        init,
        payer = maker,
        space = 8 + 32 + 32 + 32 + 8 + 8 + 1 + 1 + 1,
        seeds = [b"wl-escrow", maker.key().as_ref(), &id.to_le_bytes()],
        bump,
    )]
    pub escrow: Account<'info, WlEscrow>,

    pub system_program: Program<'info, System>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

#[derive(Accounts)]
pub struct Lock<'info> {
    #[account(mut)]
    pub taker: Signer<'info>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        seeds = [b"wl-escrow", escrow.maker.as_ref(), &escrow.id.to_le_bytes()],
        bump = escrow.bump,
        has_one = mint,
    )]
    pub escrow: Account<'info, WlEscrow>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = escrow,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = taker,
    )]
    pub taker_ata: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Confirm<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,

    /// CHECK: Receiving payment (the seller)
    #[account(mut)]
    pub seller: UncheckedAccount<'info>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        seeds = [b"wl-escrow", escrow.maker.as_ref(), &escrow.id.to_le_bytes()],
        bump = escrow.bump,
        close = seller,
    )]
    pub escrow: Account<'info, WlEscrow>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = escrow,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = seller,
    )]
    pub seller_ata: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Dispute<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,

    pub mint: InterfaceAccount<'info, Mint>,

    #[account(
        mut,
        seeds = [b"wl-escrow", escrow.maker.as_ref(), &escrow.id.to_le_bytes()],
        bump = escrow.bump,
        close = signer,
    )]
    pub escrow: Account<'info, WlEscrow>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = escrow,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = signer,
    )]
    pub buyer_ata: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,

    #[account(
        mut,
        seeds = [b"wl-escrow", maker.key().as_ref(), &escrow.id.to_le_bytes()],
        bump = escrow.bump,
        close = maker,
    )]
    pub escrow: Account<'info, WlEscrow>,

    #[account(
        mut,
        associated_token::mint = escrow.mint,
        associated_token::authority = escrow,
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
}