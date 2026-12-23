import { apiRequest, HttpError } from '../../../shared/api/http-client'
import { httpAuth } from '../../../shared/api/http-client'
import { isValidLogin, isValidPassword, toAuthEmail } from '../lib/credentials'
import { mapUserToProfile } from '../lib/map-profile'
import type { AppProfile } from '../../../shared/types'

export type SignInResult =
  | { success: true; profile: AppProfile }
  | { success: false; message: string }

type LocalUser = {
  id: string
  email?: string
  user_metadata?: Record<string, unknown>
  app_metadata: { role?: string; trainer_id?: number; full_name?: string }
}

type LocalSession = { user: LocalUser }
type Session = LocalSession
type User = LocalUser

type ManageTrainerAuthAction =
  | { action: 'create'; trainer_id: number; login: string; password: string }
  | { action: 'reset_password'; trainer_id: number; password: string }
  | { action: 'disable'; trainer_id: number }

type ManageAccountAction =
  | { action: 'change_password'; current_password: string; new_password: string }
  | { action: 'change_login'; new_login: string; current_password: string }

async function invokeManageTrainerAuth(body: ManageTrainerAuthAction) {
  return apiRequest('/admin/trainer-auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function invokeManageAccount(body: ManageAccountAction) {
  return apiRequest('/account', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export async function signIn(login: string, password: string): Promise<SignInResult> {
  const normalizedLogin = login.trim().toLowerCase()
  if (!normalizedLogin || !password) {
    return { success: false, message: 'Введите логин и пароль' }
  }

  const { data, error } = await httpAuth.auth.signInWithPassword({
    email: toAuthEmail(normalizedLogin),
    password,
  })

  if (error) {
    if (!(error instanceof HttpError) || error.status !== 401) {
      return { success: false, message: 'Authentication service is temporarily unavailable. Please try again later.' }
    }
    return { success: false, message: 'Неверный логин или пароль' }
  }

  const profile = mapUserToProfile(data.user)
  if (!profile) {
    await httpAuth.auth.signOut()
    return { success: false, message: 'Учётная запись не имеет доступа к приложению' }
  }

  return { success: true, profile }
}

export async function signOut(): Promise<void> {
  const { error } = await httpAuth.auth.signOut()
  if (error) throw error
}

export async function getSession(): Promise<Session | null> {
  const { data, error } = await httpAuth.auth.getSession()
  if (!error) return data.session
  if (error instanceof HttpError && error.status === 401) return null
  throw error
}

export function getProfileFromSession(session: Session | null): AppProfile | null {
  return mapUserToProfile(session?.user)
}

export function onAuthStateChange(
  _callback: (profile: AppProfile | null, user: User | null) => void,
) {
  return { unsubscribe() {} }
}

export async function createTrainerAuth(
  trainerId: number,
  login: string,
  password: string,
): Promise<void> {
  const normalizedLogin = login.trim().toLowerCase()
  if (!isValidLogin(normalizedLogin)) {
    throw new Error('Логин: 3–32 символа, латиница, цифры и _')
  }
  if (!isValidPassword(password)) {
    throw new Error('Пароль должен содержать не менее 8 символов')
  }
  await invokeManageTrainerAuth({
    action: 'create',
    trainer_id: trainerId,
    login: normalizedLogin,
    password,
  })
}

export async function resetTrainerPassword(
  trainerId: number,
  password: string,
): Promise<void> {
  if (!isValidPassword(password)) {
    throw new Error('Пароль должен содержать не менее 8 символов')
  }
  await invokeManageTrainerAuth({
    action: 'reset_password',
    trainer_id: trainerId,
    password,
  })
}

export async function disableTrainerAuth(trainerId: number): Promise<void> {
  await invokeManageTrainerAuth({ action: 'disable', trainer_id: trainerId })
}

export async function getAccountLogin(): Promise<string | null> {
  const session = await getSession()
  const user = session?.user
  if (!user) return null

  const metadataLogin = user.user_metadata?.login
  if (typeof metadataLogin === 'string' && metadataLogin.trim()) {
    return metadataLogin.trim().toLowerCase()
  }

  const email = user.email
  if (email?.endsWith('@cb-tr.local')) {
    return email.slice(0, -'@cb-tr.local'.length).toLowerCase()
  }

  return null
}

export async function changeOwnPassword(
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  if (!currentPassword || !newPassword) {
    throw new Error('Укажите текущий и новый пароль')
  }
  if (!isValidPassword(newPassword)) {
    throw new Error('Новый пароль должен содержать не менее 8 символов')
  }
  if (currentPassword === newPassword) {
    throw new Error('Новый пароль должен отличаться от текущего')
  }

  await invokeManageAccount({
    action: 'change_password',
    current_password: currentPassword,
    new_password: newPassword,
  })
}

export async function changeOwnLogin(
  newLogin: string,
  currentPassword: string,
): Promise<void> {
  const normalizedLogin = newLogin.trim().toLowerCase()
  if (!normalizedLogin || !currentPassword) {
    throw new Error('Укажите новый логин и текущий пароль')
  }
  if (!isValidLogin(normalizedLogin)) {
    throw new Error('Логин: 3–32 символа, латиница, цифры и _')
  }

  await invokeManageAccount({
    action: 'change_login',
    new_login: normalizedLogin,
    current_password: currentPassword,
  })
}
