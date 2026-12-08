import React, { createContext, useContext, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import type { Profile } from '../types';
import type { User, Session } from '@supabase/supabase-js';
import { compressAvatar } from '../lib/compression';
import { registerCurrentDeviceSession, getEffectiveAccountState } from '../services/authService';
import { getOAuthRedirectUrl } from '../config/environment';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

export interface SavedAccount {
  id: string;
  user_code: string;
  username: string;
  display_name: string;
  avatar_url?: string | null;
  email?: string | null;
}

interface AuthContextType {
  user: User | null;
  session: Session | null;
  profile: Profile | null;
  isLoading: boolean;
  isAdmin: boolean;
  accountAccess: { allowed: boolean; state: string; reason?: string };
  savedAccounts: SavedAccount[];
  signIn: (identifier: string, password: string) => Promise<{ error?: string }>;
  signInWithGoogle: () => Promise<{ error?: string }>;
  signUp: (data: {
    username: string;
    displayName: string;
    email: string;
    phone?: string;
    password: string;
    avatarFile?: File | null;
  }) => Promise<{ error?: string }>;
  signOut: () => Promise<void>;
  updateProfile: (updates: Partial<Profile>) => Promise<{ error?: string }>;
  updateLocation: (lat: number, lon: number) => Promise<void>;
  deleteAccount: () => Promise<{ error?: string }>;
  refreshProfile: () => Promise<void>;
  changePassword: (newPassword: string) => Promise<{ error?: string }>;
  resetPassword: (email: string) => Promise<{ error?: string }>;
  removeSavedAccount: (id: string) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [savedAccounts, setSavedAccounts] = useState<SavedAccount[]>(() => {
    try {
      const stored =
        localStorage.getItem('guruchat_saved_accounts') ||
        localStorage.getItem('chatbase_saved_accounts');
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });

  const saveAccountLocally = (p: Profile) => {
    try {
      setSavedAccounts((prev) => {
        const filtered = prev.filter((a) => a.id !== p.id);
        const updated = [
          {
            id: p.id,
            user_code: p.user_code,
            username: p.username,
            display_name: p.display_name,
            avatar_url: p.avatar_url,
            email: p.email,
          },
          ...filtered,
        ].slice(0, 5);
        localStorage.setItem('guruchat_saved_accounts', JSON.stringify(updated));
        localStorage.setItem('chatbase_saved_accounts', JSON.stringify(updated));
        return updated;
      });
    } catch (e) {
      console.warn('Failed to store saved account', e);
    }
  };

  const removeSavedAccount = (id: string) => {
    setSavedAccounts((prev) => {
      const updated = prev.filter((a) => a.id !== id);
      localStorage.setItem('guruchat_saved_accounts', JSON.stringify(updated));
      localStorage.setItem('chatbase_saved_accounts', JSON.stringify(updated));
      return updated;
    });
  };

  const fetchProfile = async (userId: string) => {
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .single();

      if (error) {
        console.warn('Profile fetch warning:', error.message);
      } else if (data) {
        const prof = data as Profile;
        setProfile(prof);
        saveAccountLocally(prof);
      }
    } catch (err) {
      console.error('Error fetching profile:', err);
    }
  };

  const refreshProfile = async () => {
    if (user) {
      await fetchProfile(user.id);
    }
  };

  useEffect(() => {
    // Initial session check
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        fetchProfile(session.user.id);
        registerCurrentDeviceSession(session.user.id).catch(() => {});
      }
      setIsLoading(false);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (_event, session) => {
        setSession(session);
        setUser(session?.user ?? null);
        if (session?.user) {
          await fetchProfile(session.user.id);
          registerCurrentDeviceSession(session.user.id).catch(() => {});
        } else {
          setProfile(null);
        }
        setIsLoading(false);
      }
    );

    let appUrlHandle: { remove: () => Promise<void> } | null = null;
    if (Capacitor.isNativePlatform()) {
      CapacitorApp.addListener('appUrlOpen', async ({ url }) => {
        try {
          if (!url || (!url.includes('login-callback') && !url.includes('auth-callback'))) return;
          const parsed = new URL(url);
          const code = parsed.searchParams.get('code');
          if (code) {
            await supabase.auth.exchangeCodeForSession(code);
            return;
          }
          const hash = parsed.hash ? parsed.hash.replace(/^#/, '') : parsed.search.replace(/^\?/, '');
          const hashParams = new URLSearchParams(hash);
          const access_token = hashParams.get('access_token');
          const refresh_token = hashParams.get('refresh_token');
          if (access_token && refresh_token) {
            await supabase.auth.setSession({ access_token, refresh_token });
          }
        } catch (err) {
          console.error('Native OAuth callback error:', err);
        }
      }).then((h) => {
        appUrlHandle = h;
      });
    }

    return () => {
      subscription.unsubscribe();
      appUrlHandle?.remove().catch(() => {});
    };
  }, []);

  const signIn = async (identifier: string, password: string) => {
    try {
      let emailToUse = identifier.trim();

      // If user typed username, unique user code (ID), or phone, resolve email via secure RPC
      if (!emailToUse.includes('@')) {
        const { data: resolvedEmail, error: rpcError } = await supabase.rpc(
          'get_email_by_identifier',
          { identifier: emailToUse }
        );

        if (!rpcError && resolvedEmail) {
          emailToUse = resolvedEmail;
        } else {
          // Fallback check
          const query = supabase.from('profiles').select('email');
          if (emailToUse.toUpperCase().startsWith('HG')) {
            query.or('user_code.eq.' + emailToUse.toUpperCase() + ',hgj_id.eq.' + emailToUse.toUpperCase());
          } else {
            query.ilike('username', emailToUse);
          }
          const { data: fallbackData } = await query.maybeSingle();
          if (fallbackData?.email) {
            emailToUse = fallbackData.email;
          } else {
            return { error: 'Account not found. Please check your GuruChat ID or Username.' };
          }
        }
      } else {
        emailToUse = emailToUse.toLowerCase();
      }

      const { error } = await supabase.auth.signInWithPassword({
        email: emailToUse.toLowerCase(),
        password,
      });

      if (error) {
        if (error.message.includes('Invalid login credentials')) {
          return { error: 'Galat Password ya Login ID. Kripya apna sahi password dalein.' };
        }
        if (error.message.includes('Email not confirmed')) {
          return { error: 'Account verify nahi hua tha. Kripya ek baar aur login button dabayein.' };
        }
        return { error: error.message };
      }

      return {};
    } catch (err: any) {
      return { error: err.message || 'Failed to sign in.' };
    }
  };

  const signInWithGoogle = async (): Promise<{ error?: string }> => {
    try {
      const redirectTo = getOAuthRedirectUrl();
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          queryParams: {
            access_type: 'offline',
          },
        },
      });
      if (error) return { error: error.message };
      return {};
    } catch (err: any) {
      return { error: err.message || 'Google sign-in failed.' };
    }
  };

  const signUp = async ({
    username,
    displayName,
    email,
    phone,
    password,
    avatarFile,
  }: {
    username: string;
    displayName: string;
    email: string;
    phone?: string;
    password: string;
    avatarFile?: File | null;
  }) => {
    try {
      const cleanUsername = username.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (cleanUsername.length < 3) {
        return { error: 'Username must be at least 3 alphanumeric characters.' };
      }

      // Check if username is already taken
      const { data: existingUser } = await supabase
        .from('profiles')
        .select('id')
        .ilike('username', cleanUsername)
        .maybeSingle();

      if (existingUser) {
        return { error: 'This username is already taken. Please pick another.' };
      }

      let avatarUrl: string | undefined;
      if (avatarFile) {
        const compressedAvatar = await compressAvatar(avatarFile).catch(() => avatarFile);
        const fileExt = compressedAvatar.type?.includes('webp') ? 'webp' : 'jpg';
        const fileName = `${Date.now()}_${Math.random().toString(36).substring(7)}.${fileExt}`;
        const { data: uploadData, error: uploadErr } = await supabase.storage
          .from('avatars')
          .upload(fileName, compressedAvatar, { upsert: true });

        if (!uploadErr && uploadData) {
          const { data: publicUrlData } = supabase.storage
            .from('avatars')
            .getPublicUrl(fileName);
          avatarUrl = publicUrlData.publicUrl;
        }
      }

      // Register user: try RPC first, with standard Supabase Auth fallback
      let regSuccess = false;
      let createdUserId: string | null = null;

      try {
        const { data: regResult, error: regError } = await supabase.rpc('register_user', {
          p_email: email.trim(),
          p_password: password,
          p_username: cleanUsername,
          p_display_name: displayName.trim(),
          p_phone: phone?.trim() || null,
          p_avatar_url: avatarUrl || null,
        });

        if (!regError && regResult && typeof regResult === 'object') {
          if ('error' in regResult) {
            return { error: (regResult as { error: string }).error };
          }
          if ('user_id' in regResult) {
            createdUserId = (regResult as { user_id: string }).user_id;
            regSuccess = true;
          }
        }
      } catch {}

      if (!regSuccess) {
        const { data: authData, error: authErr } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: {
            data: {
              full_name: displayName.trim(),
              name: displayName.trim(),
              username: cleanUsername,
              avatar_url: avatarUrl || null,
            }
          }
        });
        if (authErr) return { error: authErr.message };
        if (authData?.user) {
          createdUserId = authData.user.id;
          try {
            await supabase.from('profiles').upsert({
              id: authData.user.id,
              email: email.trim(),
              username: cleanUsername,
              display_name: displayName.trim(),
              avatar_url: avatarUrl || null,
              phone: phone?.trim() || null,
            }, { onConflict: 'id' });
          } catch {}
        }
      }

      // Auto sign-in the newly registered user immediately
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });

      if (signInError) {
        return { error: signInError.message };
      }

      if (createdUserId) {
        await fetchProfile(createdUserId);
      }

      return {};
    } catch (err: any) {
      return { error: err.message || 'Registration failed.' };
    }
  };

  const signOut = async () => {
    await supabase.auth.signOut();
    setUser(null);
    setSession(null);
    setProfile(null);
  };

  const updateProfile = async (updates: Partial<Profile>) => {
    if (!user) return { error: 'Not authenticated' };
    try {
      const { error } = await supabase
        .from('profiles')
        .update({
          ...updates,
          updated_at: new Date().toISOString(),
        })
        .eq('id', user.id);

      if (error) return { error: error.message };

      await fetchProfile(user.id);
      return {};
    } catch (err: any) {
      return { error: err.message };
    }
  };

  const updateLocation = async (latitude: number, longitude: number) => {
    if (!user) return;
    try {
      await supabase
        .from('profiles')
        .update({
          latitude,
          longitude,
          location_updated_at: new Date().toISOString(),
        })
        .eq('id', user.id);
    } catch (err) {
      console.error('Failed to update location:', err);
    }
  };

  const deleteAccount = async () => {
    if (!user) return { error: 'Not logged in.' };
    try {
      // Mark as suspended / deleted in profiles
      await supabase.from('profiles').delete().eq('id', user.id);
      await signOut();
      return {};
    } catch (err: any) {
      return { error: err.message };
    }
  };

  const changePassword = async (newPassword: string) => {
    try {
      if (newPassword.length < 6) {
        return { error: 'Password must be at least 6 characters.' };
      }
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) return { error: error.message };
      return {};
    } catch (err: any) {
      return { error: err.message || 'Failed to update password.' };
    }
  };

  const resetPassword = async (email: string) => {
    try {
      const cleanEmail = email.trim().toLowerCase();
      if (!cleanEmail || !cleanEmail.includes('@')) {
        return { error: 'Please provide a valid email address.' };
      }
      const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: window.location.origin,
      });
      if (error) return { error: error.message };
      return {};
    } catch (err: any) {
      return { error: err.message || 'Failed to send password reset email.' };
    }
  };

  const isAdmin = profile?.role === 'admin';
  const accountAccess = getEffectiveAccountState(profile, user);

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        profile,
        isLoading,
        isAdmin,
        accountAccess,
        savedAccounts,
        signIn,
        signInWithGoogle,
        signUp,
        signOut,
        updateProfile,
        updateLocation,
        deleteAccount,
        refreshProfile,
        changePassword,
        resetPassword,
        removeSavedAccount,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
};
