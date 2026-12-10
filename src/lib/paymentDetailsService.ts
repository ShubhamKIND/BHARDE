/**
 * BHARDE V1 — User Payment Details & Private UPI QR Storage Service
 *
 * Manages public.user_payment_details and private storage bucket 'upi-qr-codes'.
 *
 * Security & Privacy:
 * - Never exposes public.profiles.phone to other members.
 * - Uses authenticated RLS + private signed URLs (never public bucket URLs).
 * - Validates QR files (extension, MIME, size, and PNG/JPEG magic bytes) before upload.
 * - Cleans up orphaned storage objects if DB persistence fails.
 */

import { supabase } from './supabase';
import type { Database } from '../types/database.types';
import {
  validateQrImageFile,
  validateUpiId,
  verifyQrImageMagicBytes,
} from '../utils/upi';

export const UPI_QR_BUCKET = 'upi-qr-codes';
const SIGNED_URL_TTL_SECONDS = 3600;
const USER_PAYMENT_DETAILS_SELECT =
  'user_id, upi_id, upi_qr_path, created_at, updated_at' as const;
const CO_MEMBER_PAYMENT_DETAILS_SELECT =
  'user_id, upi_id, upi_qr_path' as const;

type UserPaymentDetailsRow =
  Database['public']['Tables']['user_payment_details']['Row'];

export interface UserPaymentDetails {
  readonly userId: string;
  readonly upiId: string | null;
  readonly upiQrPath: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReceiverPaymentDetails {
  readonly userId: string;
  readonly upiId: string | null;
  readonly upiQrPath: string | null;
  readonly qrSignedUrl: string | null;
}

function mapRow(row: UserPaymentDetailsRow): UserPaymentDetails {
  return {
    userId: row.user_id,
    upiId: row.upi_id,
    upiQrPath: row.upi_qr_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function generateQrObjectPath(userId: string, extension: string): string {
  const randomPart =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `${userId}/qr-${Date.now()}-${randomPart}.${extension}`;
}

/**
 * Generates a short-lived signed URL for a private UPI QR image in storage.
 */
export async function getPaymentQrSignedUrl(
  qrPath: string | null | undefined,
): Promise<string | null> {
  if (!qrPath || !supabase.storage) {
    return null;
  }
  try {
    const { data, error } = await supabase.storage
      .from(UPI_QR_BUCKET)
      .createSignedUrl(qrPath, SIGNED_URL_TTL_SECONDS);
    if (error || !data?.signedUrl) {
      return null;
    }
    return data.signedUrl;
  } catch {
    return null;
  }
}

/**
 * Fetches the authenticated user's own UPI payment details.
 */
export async function fetchMyPaymentDetails(
  userId: string,
): Promise<UserPaymentDetails | null> {
  if (!userId) return null;

  const { data, error } = await supabase
    .from('user_payment_details')
    .select(USER_PAYMENT_DETAILS_SELECT)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error('Could not load your payment details. Please try again.');
  }
  return data ? mapRow(data) : null;
}

/**
 * Saves, updates, or clears the authenticated user's optional UPI ID.
 */
export async function saveMyUpiId(
  userId: string,
  rawUpiId: string | null,
): Promise<UserPaymentDetails | null> {
  if (!userId) {
    throw new Error('You must be signed in to update your UPI ID.');
  }

  let nextUpiId: string | null = null;
  if (rawUpiId !== null && rawUpiId.trim().length > 0) {
    const validation = validateUpiId(rawUpiId);
    if (!validation.valid) {
      throw new Error(validation.error);
    }
    nextUpiId = validation.normalized;
  }

  const existing = await fetchMyPaymentDetails(userId);
  if (nextUpiId === null && !existing?.upiQrPath) {
    if (existing) {
      const { error: deleteErr } = await supabase
        .from('user_payment_details')
        .delete()
        .eq('user_id', userId);
      if (deleteErr) {
        throw new Error('Could not remove your UPI ID. Please try again.');
      }
    }
    return null;
  }

  const { data, error } = await supabase
    .from('user_payment_details')
    .upsert(
      {
        user_id: userId,
        upi_id: nextUpiId,
        upi_qr_path: existing?.upiQrPath ?? null,
      },
      { onConflict: 'user_id' },
    )
    .select(USER_PAYMENT_DETAILS_SELECT)
    .single();

  if (error || !data) {
    throw new Error('Could not save your UPI ID. Please try again.');
  }

  return mapRow(data);
}

/**
 * Validates and uploads a UPI QR code image to private storage and saves its path.
 * Never leaves orphaned files if database save fails.
 */
export async function uploadMyUpiQr(
  userId: string,
  file: File,
  previousQrPath?: string | null,
): Promise<{ details: UserPaymentDetails; signedUrl: string | null }> {
  if (!userId) {
    throw new Error('You must be signed in to upload a QR code.');
  }

  const fileCheck = validateQrImageFile(file);
  if (!fileCheck.valid) {
    throw new Error(fileCheck.error);
  }

  const hasValidHeader = await verifyQrImageMagicBytes(file);
  if (!hasValidHeader) {
    throw new Error(
      'Invalid image file. Please select a genuine PNG, JPG, or JPEG QR code image.',
    );
  }

  if (!supabase.storage) {
    throw new Error('Storage is unavailable right now. Please try again.');
  }

  const newPath = generateQrObjectPath(userId, fileCheck.extension);
  const { error: uploadError } = await supabase.storage
    .from(UPI_QR_BUCKET)
    .upload(newPath, file, {
      contentType: fileCheck.contentType,
      upsert: false,
    });

  if (uploadError) {
    throw new Error('Could not upload QR code image. Please try again.');
  }

  const existing = await fetchMyPaymentDetails(userId);
  const { data, error: dbError } = await supabase
    .from('user_payment_details')
    .upsert(
      {
        user_id: userId,
        upi_id: existing?.upiId ?? null,
        upi_qr_path: newPath,
      },
      { onConflict: 'user_id' },
    )
    .select(USER_PAYMENT_DETAILS_SELECT)
    .single();

  if (dbError || !data) {
    // Clean up newly uploaded file so no orphan object remains
    await supabase.storage.from(UPI_QR_BUCKET).remove([newPath]);
    throw new Error('Could not save QR code details. Please try again.');
  }

  const oldPath = previousQrPath ?? existing?.upiQrPath ?? null;
  if (oldPath && oldPath !== newPath) {
    await supabase.storage.from(UPI_QR_BUCKET).remove([oldPath]);
  }

  const signedUrl = await getPaymentQrSignedUrl(newPath);
  return {
    details: mapRow(data),
    signedUrl,
  };
}

/**
 * Removes the authenticated user's saved UPI QR code from DB and private storage.
 */
export async function removeMyUpiQr(
  userId: string,
  currentQrPath?: string | null,
): Promise<UserPaymentDetails | null> {
  if (!userId) {
    throw new Error('You must be signed in to remove your QR code.');
  }

  const existing = await fetchMyPaymentDetails(userId);
  const pathToDelete = currentQrPath ?? existing?.upiQrPath ?? null;

  let nextDetails: UserPaymentDetails | null = null;
  if (existing) {
    if (!existing.upiId) {
      const { error: deleteErr } = await supabase
        .from('user_payment_details')
        .delete()
        .eq('user_id', userId);
      if (deleteErr) {
        throw new Error('Could not remove your QR code. Please try again.');
      }
      nextDetails = null;
    } else {
      const { data, error: updateErr } = await supabase
        .from('user_payment_details')
        .update({ upi_qr_path: null })
        .eq('user_id', userId)
        .select(USER_PAYMENT_DETAILS_SELECT)
        .single();
      if (updateErr || !data) {
        throw new Error('Could not remove your QR code. Please try again.');
      }
      nextDetails = mapRow(data);
    }
  }

  if (pathToDelete && supabase.storage) {
    await supabase.storage.from(UPI_QR_BUCKET).remove([pathToDelete]);
  }

  return nextDetails;
}

/**
 * Fetches UPI payment details + signed QR URLs for active group co-members.
 * Keyed by Supabase auth user_id.
 */
export async function fetchCoMemberPaymentDetails(
  userIds: ReadonlyArray<string>,
): Promise<Record<string, ReceiverPaymentDetails>> {
  const uniqueIds = Array.from(
    new Set(userIds.filter((id) => typeof id === 'string' && id.trim().length > 0)),
  );
  if (uniqueIds.length === 0) {
    return {};
  }

  const { data, error } = await supabase
    .from('user_payment_details')
    .select(CO_MEMBER_PAYMENT_DETAILS_SELECT)
    .in('user_id', uniqueIds);

  if (error) {
    throw new Error('Could not load recipient payment details. Please try again.');
  }

  if (!data || data.length === 0) {
    return {};
  }

  const entries = await Promise.all(
    data.map(async (row) => {
      const qrSignedUrl = row.upi_qr_path
        ? await getPaymentQrSignedUrl(row.upi_qr_path)
        : null;
      return [
        row.user_id,
        {
          userId: row.user_id,
          upiId: row.upi_id,
          upiQrPath: row.upi_qr_path,
          qrSignedUrl,
        } satisfies ReceiverPaymentDetails,
      ] as const;
    }),
  );

  return Object.fromEntries(entries);
}
