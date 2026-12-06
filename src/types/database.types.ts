
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {

  "public": {
          Tables: {
            "group_invites": {
                  Row: {
                    "created_at": string,"created_by_member_id": string,"expires_at": string | null,"group_id": string,"id": string,"invite_code_hash": string,"max_uses": number | null,"revoked_at": string | null,"use_count": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by_member_id": string,"expires_at"?: string | null,"group_id": string,"id"?: string,"invite_code_hash": string,"max_uses"?: number | null,"revoked_at"?: string | null,"use_count"?: number
                  }
                  Update: {
                    "created_at"?: string,"created_by_member_id"?: string,"expires_at"?: string | null,"group_id"?: string,"id"?: string,"invite_code_hash"?: string,"max_uses"?: number | null,"revoked_at"?: string | null,"use_count"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_group_invites_creator_member"
      columns: ["created_by_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "group_invites_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    }
                  ]
                },"group_members": {
                  Row: {
                    "display_name": string,"display_name_override": string | null,"group_id": string,"id": string,"joined_at": string,"left_at": string | null,"role": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "display_name": string,"display_name_override"?: string | null,"group_id": string,"id"?: string,"joined_at"?: string,"left_at"?: string | null,"role"?: string,"user_id": string
                  }
                  Update: {
                    "display_name"?: string,"display_name_override"?: string | null,"group_id"?: string,"id"?: string,"joined_at"?: string,"left_at"?: string | null,"role"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "group_members_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "group_members_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"group_messages": {
                  Row: {
                    "body": string,"client_nonce": string | null,"created_at": string,"group_id": string,"id": string,"sender_member_id": string,"sender_name_snapshot": string,"sender_user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "body": string,"client_nonce"?: string | null,"created_at"?: string,"group_id": string,"id"?: string,"sender_member_id"?: string,"sender_name_snapshot"?: string,"sender_user_id"?: string
                  }
                  Update: {
                    [_ in never]: never
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_group_messages_sender_member"
      columns: ["sender_member_id","group_id","sender_user_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id","user_id"]
    },{
      foreignKeyName: "group_messages_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "group_messages_sender_user_id_fkey"
      columns: ["sender_user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"groups": {
                  Row: {
                    "created_at": string,"created_by": string,"description": string | null,"id": string,"name": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by": string,"description"?: string | null,"id"?: string,"name": string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string,"description"?: string | null,"id"?: string,"name"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "groups_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"ledger_entries": {
                  Row: {
                    "amount_paise": number,"created_at": string,"event_id": string,"from_member_id": string,"from_member_name_snapshot": string,"group_id": string,"id": string,"idempotency_key": string,"refund_id": string | null,"ride_id": string | null,"settlement_id": string | null,"to_member_id": string,"to_member_name_snapshot": string,"type": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount_paise": number,"created_at"?: string,"event_id": string,"from_member_id": string,"from_member_name_snapshot": string,"group_id": string,"id"?: string,"idempotency_key": string,"refund_id"?: string | null,"ride_id"?: string | null,"settlement_id"?: string | null,"to_member_id": string,"to_member_name_snapshot": string,"type": string
                  }
                  Update: {
                    "amount_paise"?: number,"created_at"?: string,"event_id"?: string,"from_member_id"?: string,"from_member_name_snapshot"?: string,"group_id"?: string,"id"?: string,"idempotency_key"?: string,"refund_id"?: string | null,"ride_id"?: string | null,"settlement_id"?: string | null,"to_member_id"?: string,"to_member_name_snapshot"?: string,"type"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_ledger_entries_from_member"
      columns: ["from_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_ledger_entries_refund"
      columns: ["refund_id","group_id"]
isOneToOne: false
      referencedRelation: "refunds"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_ledger_entries_ride"
      columns: ["ride_id","group_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_ledger_entries_settlement"
      columns: ["settlement_id","group_id"]
isOneToOne: false
      referencedRelation: "settlements"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_ledger_entries_to_member"
      columns: ["to_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "ledger_entries_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    }
                  ]
                },"notifications": {
                  Row: {
                    "amount_paise": number,"counterparty_member_id": string,"counterparty_name_snapshot": string,"created_at": string,"group_id": string,"id": string,"initiator_member_id": string,"initiator_name_snapshot": string,"is_read": boolean,"note": string | null,"notification_recipient_member_id": string,"notification_type": string,"payment_method": string | null,"read_at": string | null,"recipient_user_id": string,"refund_id": string | null,"resolved_at": string | null,"settlement_id": string | null,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount_paise": number,"counterparty_member_id": string,"counterparty_name_snapshot": string,"created_at"?: string,"group_id": string,"id"?: string,"initiator_member_id": string,"initiator_name_snapshot": string,"is_read"?: boolean,"note"?: string | null,"notification_recipient_member_id": string,"notification_type": string,"payment_method"?: string | null,"read_at"?: string | null,"recipient_user_id": string,"refund_id"?: string | null,"resolved_at"?: string | null,"settlement_id"?: string | null,"status"?: string
                  }
                  Update: {
                    "amount_paise"?: number,"counterparty_member_id"?: string,"counterparty_name_snapshot"?: string,"created_at"?: string,"group_id"?: string,"id"?: string,"initiator_member_id"?: string,"initiator_name_snapshot"?: string,"is_read"?: boolean,"note"?: string | null,"notification_recipient_member_id"?: string,"notification_type"?: string,"payment_method"?: string | null,"read_at"?: string | null,"recipient_user_id"?: string,"refund_id"?: string | null,"resolved_at"?: string | null,"settlement_id"?: string | null,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_notifications_counterparty_member"
      columns: ["counterparty_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_notifications_initiator_member"
      columns: ["initiator_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_notifications_recipient_identity"
      columns: ["notification_recipient_member_id","group_id","recipient_user_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id","user_id"]
    },{
      foreignKeyName: "fk_notifications_refund"
      columns: ["refund_id","group_id"]
isOneToOne: false
      referencedRelation: "refunds"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_notifications_refund_parties"
      columns: ["refund_id","group_id","initiator_member_id","counterparty_member_id"]
isOneToOne: false
      referencedRelation: "refunds"
      referencedColumns: ["id","group_id","refunding_member_id","receiving_member_id"]
    },{
      foreignKeyName: "fk_notifications_settlement"
      columns: ["settlement_id","group_id"]
isOneToOne: false
      referencedRelation: "settlements"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_notifications_settlement_parties"
      columns: ["settlement_id","group_id","initiator_member_id","counterparty_member_id"]
isOneToOne: false
      referencedRelation: "settlements"
      referencedColumns: ["id","group_id","payer_member_id","recipient_member_id"]
    },{
      foreignKeyName: "notifications_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "notifications_recipient_user_id_fkey"
      columns: ["recipient_user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"profiles": {
                  Row: {
                    "avatar_url": string | null,"created_at": string,"display_name": string,"id": string,"phone": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "avatar_url"?: string | null,"created_at"?: string,"display_name": string,"id": string,"phone"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "avatar_url"?: string | null,"created_at"?: string,"display_name"?: string,"id"?: string,"phone"?: string | null,"updated_at"?: string
                  }
                  Relationships: [

                  ]
                },"refund_allocations": {
                  Row: {
                    "allocation_state": string,"amount_paise": number,"created_at": string,"creditor_member_id": string,"debtor_member_id": string,"group_id": string,"id": string,"refund_id": string,"ride_id": string,"settlement_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "allocation_state"?: string,"amount_paise": number,"created_at"?: string,"creditor_member_id": string,"debtor_member_id": string,"group_id": string,"id"?: string,"refund_id": string,"ride_id": string,"settlement_id": string,"updated_at"?: string
                  }
                  Update: {
                    "allocation_state"?: string,"amount_paise"?: number,"created_at"?: string,"creditor_member_id"?: string,"debtor_member_id"?: string,"group_id"?: string,"id"?: string,"refund_id"?: string,"ride_id"?: string,"settlement_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_refund_allocations_refund"
      columns: ["refund_id","group_id","creditor_member_id","debtor_member_id"]
isOneToOne: false
      referencedRelation: "refunds"
      referencedColumns: ["id","group_id","refunding_member_id","receiving_member_id"]
    },{
      foreignKeyName: "fk_refund_allocations_refund_settlement"
      columns: ["refund_id","group_id","settlement_id"]
isOneToOne: false
      referencedRelation: "refunds"
      referencedColumns: ["id","group_id","original_settlement_id"]
    },{
      foreignKeyName: "fk_refund_allocations_ride"
      columns: ["ride_id","group_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_refund_allocations_settlement_allocation"
      columns: ["settlement_id","ride_id","debtor_member_id","creditor_member_id","group_id"]
isOneToOne: false
      referencedRelation: "settlement_allocations"
      referencedColumns: ["settlement_id","ride_id","debtor_member_id","creditor_member_id","group_id"]
    }
                  ]
                },"refunds": {
                  Row: {
                    "amount_paise": number,"confirmation_idempotency_key": string,"created_at": string,"group_id": string,"id": string,"note": string | null,"original_settlement_id": string,"receiving_member_id": string,"receiving_name_snapshot": string,"refunding_member_id": string,"refunding_name_snapshot": string,"reported_by_member_id": string,"request_idempotency_key": string,"resolved_at": string | null,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount_paise": number,"confirmation_idempotency_key": string,"created_at"?: string,"group_id": string,"id"?: string,"note"?: string | null,"original_settlement_id": string,"receiving_member_id": string,"receiving_name_snapshot": string,"refunding_member_id": string,"refunding_name_snapshot": string,"reported_by_member_id": string,"request_idempotency_key": string,"resolved_at"?: string | null,"status"?: string
                  }
                  Update: {
                    "amount_paise"?: number,"confirmation_idempotency_key"?: string,"created_at"?: string,"group_id"?: string,"id"?: string,"note"?: string | null,"original_settlement_id"?: string,"receiving_member_id"?: string,"receiving_name_snapshot"?: string,"refunding_member_id"?: string,"refunding_name_snapshot"?: string,"reported_by_member_id"?: string,"request_idempotency_key"?: string,"resolved_at"?: string | null,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_refunds_original_settlement_parties"
      columns: ["original_settlement_id","group_id","receiving_member_id","refunding_member_id"]
isOneToOne: false
      referencedRelation: "settlements"
      referencedColumns: ["id","group_id","payer_member_id","recipient_member_id"]
    },{
      foreignKeyName: "fk_refunds_reporter"
      columns: ["reported_by_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "refunds_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    }
                  ]
                },"ride_shares": {
                  Row: {
                    "amount_paise": number,"created_at": string,"group_id": string,"id": string,"member_id": string,"member_name_snapshot": string,"ride_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount_paise": number,"created_at"?: string,"group_id": string,"id"?: string,"member_id": string,"member_name_snapshot": string,"ride_id": string
                  }
                  Update: {
                    "amount_paise"?: number,"created_at"?: string,"group_id"?: string,"id"?: string,"member_id"?: string,"member_name_snapshot"?: string,"ride_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_ride_shares_member"
      columns: ["member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_ride_shares_ride"
      columns: ["ride_id","group_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id","group_id"]
    }
                  ]
                },"rides": {
                  Row: {
                    "cancelled_at": string | null,"cancelled_by_member_id": string | null,"created_at": string,"created_by_member_id": string,"description": string,"group_id": string,"id": string,"idempotency_key": string,"paid_by_member_id": string,"paid_by_name_snapshot": string,"ride_at": string,"split_type": string,"status": string,"total_paise": number
                  }
                  ComputedFields: never
                  Insert: {
                    "cancelled_at"?: string | null,"cancelled_by_member_id"?: string | null,"created_at"?: string,"created_by_member_id": string,"description": string,"group_id": string,"id"?: string,"idempotency_key": string,"paid_by_member_id": string,"paid_by_name_snapshot": string,"ride_at": string,"split_type": string,"status"?: string,"total_paise": number
                  }
                  Update: {
                    "cancelled_at"?: string | null,"cancelled_by_member_id"?: string | null,"created_at"?: string,"created_by_member_id"?: string,"description"?: string,"group_id"?: string,"id"?: string,"idempotency_key"?: string,"paid_by_member_id"?: string,"paid_by_name_snapshot"?: string,"ride_at"?: string,"split_type"?: string,"status"?: string,"total_paise"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_rides_canceller_member"
      columns: ["cancelled_by_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_rides_creator_member"
      columns: ["created_by_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_rides_payer_member"
      columns: ["paid_by_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "rides_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    }
                  ]
                },"settlement_allocations": {
                  Row: {
                    "allocation_state": string,"amount_paise": number,"created_at": string,"creditor_member_id": string,"debtor_member_id": string,"group_id": string,"id": string,"ride_id": string,"settlement_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "allocation_state"?: string,"amount_paise": number,"created_at"?: string,"creditor_member_id": string,"debtor_member_id": string,"group_id": string,"id"?: string,"ride_id": string,"settlement_id": string,"updated_at"?: string
                  }
                  Update: {
                    "allocation_state"?: string,"amount_paise"?: number,"created_at"?: string,"creditor_member_id"?: string,"debtor_member_id"?: string,"group_id"?: string,"id"?: string,"ride_id"?: string,"settlement_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_settlement_allocations_ride"
      columns: ["ride_id","group_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_settlement_allocations_settlement"
      columns: ["settlement_id","group_id","debtor_member_id","creditor_member_id"]
isOneToOne: false
      referencedRelation: "settlements"
      referencedColumns: ["id","group_id","payer_member_id","recipient_member_id"]
    }
                  ]
                },"settlements": {
                  Row: {
                    "amount_paise": number,"confirmation_idempotency_key": string,"created_at": string,"group_id": string,"id": string,"note": string | null,"payer_member_id": string,"payer_name_snapshot": string,"payment_method": string,"recipient_member_id": string,"recipient_name_snapshot": string,"recipient_qr_path_snapshot": string | null,"recipient_upi_id_snapshot": string | null,"reported_by_member_id": string,"request_idempotency_key": string,"resolved_at": string | null,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount_paise": number,"confirmation_idempotency_key": string,"created_at"?: string,"group_id": string,"id"?: string,"note"?: string | null,"payer_member_id": string,"payer_name_snapshot": string,"payment_method": string,"recipient_member_id": string,"recipient_name_snapshot": string,"recipient_qr_path_snapshot"?: string | null,"recipient_upi_id_snapshot"?: string | null,"reported_by_member_id": string,"request_idempotency_key": string,"resolved_at"?: string | null,"status"?: string
                  }
                  Update: {
                    "amount_paise"?: number,"confirmation_idempotency_key"?: string,"created_at"?: string,"group_id"?: string,"id"?: string,"note"?: string | null,"payer_member_id"?: string,"payer_name_snapshot"?: string,"payment_method"?: string,"recipient_member_id"?: string,"recipient_name_snapshot"?: string,"recipient_qr_path_snapshot"?: string | null,"recipient_upi_id_snapshot"?: string | null,"reported_by_member_id"?: string,"request_idempotency_key"?: string,"resolved_at"?: string | null,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_settlements_payer"
      columns: ["payer_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_settlements_recipient"
      columns: ["recipient_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "fk_settlements_reporter"
      columns: ["reported_by_member_id","group_id"]
isOneToOne: false
      referencedRelation: "group_members"
      referencedColumns: ["id","group_id"]
    },{
      foreignKeyName: "settlements_group_id_fkey"
      columns: ["group_id"]
isOneToOne: false
      referencedRelation: "groups"
      referencedColumns: ["id"]
    }
                  ]
                },"user_payment_details": {
                  Row: {
                    "created_at": string,"updated_at": string,"upi_id": string | null,"upi_qr_path": string | null,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"updated_at"?: string,"upi_id"?: string | null,"upi_qr_path"?: string | null,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"updated_at"?: string,"upi_id"?: string | null,"upi_qr_path"?: string | null,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "user_payment_details_user_id_fkey"
      columns: ["user_id"]
isOneToOne: true
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                }
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "rpc_cancel_ride":
{ Args: { "p_idempotency_key": string,"p_ride_id": string }; Returns: Json
                           },
"rpc_change_member_role":
{ Args: { "p_group_id": string,"p_idempotency_key": string,"p_new_role": string,"p_target_member_id": string }; Returns: Json
                           },
"rpc_confirm_payment":
{ Args: { "p_idempotency_key": string,"p_settlement_id": string }; Returns: Json
                           },
"rpc_confirm_refund":
{ Args: { "p_idempotency_key": string,"p_refund_id": string }; Returns: Json
                           },
"rpc_create_group":
{ Args: { "p_description"?: string,"p_idempotency_key"?: string,"p_name": string }; Returns: Json
                           },
"rpc_create_ride":
{ Args: { "p_description": string,"p_group_id": string,"p_idempotency_key": string,"p_paid_by_member_id": string,"p_ride_at": string,"p_shares": Json,"p_split_type": string,"p_total_paise": number }; Returns: Json
                           },
"rpc_join_group_with_invite":
{ Args: { "p_display_name_override"?: string,"p_idempotency_key"?: string,"p_invite_code": string }; Returns: Json
                           },
"rpc_leave_group":
{ Args: { "p_group_id": string,"p_idempotency_key": string }; Returns: Json
                           },
"rpc_reject_payment":
{ Args: { "p_idempotency_key"?: string,"p_note"?: string,"p_settlement_id": string }; Returns: Json
                           },
"rpc_reject_refund":
{ Args: { "p_idempotency_key"?: string,"p_note"?: string,"p_refund_id": string }; Returns: Json
                           },
"rpc_remove_group_member":
{ Args: { "p_group_id": string,"p_idempotency_key": string,"p_target_member_id": string }; Returns: Json
                           },
"rpc_report_payment":
{ Args: { "p_allocations": Json,"p_amount_paise": number,"p_group_id": string,"p_idempotency_key"?: string,"p_note"?: string,"p_payment_method": string,"p_recipient_member_id": string,"p_recipient_upi_id"?: string }; Returns: Json
                           },
"rpc_report_refund":
{ Args: { "p_allocations": Json,"p_amount_paise": number,"p_idempotency_key"?: string,"p_note"?: string,"p_original_settlement_id": string }; Returns: Json
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "public": {
          Enums: {

          }
        }
} as const
