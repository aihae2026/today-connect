//! acl.mjs — Windows 에서 설정·원본 DB 를 "현재 Windows 사용자(+SYSTEM) 전용"으로 좁힌다.
//! icacls 대신 Win32 보안 API 로 같은 결과를 만든다:
//!   1. 현재 사용자 SID 를 토큰에서 읽는다(이름 변환 없음). 실패 = 경고 1.
//!   2. 기존 DACL 의 명시(비상속) ACE 는 두고, 사용자·SYSTEM 항목은 전체 권한으로 바꾼다(/grant:r 과 같음).
//!   3. 상속 ACE 를 버리고 보호된 DACL 로 쓴다(/inheritance:r 과 같음). 실패 = 경고 2.
//! 다른 OS 에서는 아무것도 하지 않는다.

#[cfg_attr(not(windows), allow(dead_code))]
pub const WARN_NO_SID: &str = "현재 Windows 사용자를 확인하지 못해 폴더 권한을 좁히지 않았습니다. 폴더 접근 권한을 직접 확인해 주세요.";
#[cfg_attr(not(windows), allow(dead_code))]
pub const WARN_APPLY: &str = "이 위치에서는 Windows 폴더 권한을 바꾸지 못했습니다(공유 폴더·NAS 등). 이 폴더에 접근할 수 있는 사람을 기관에서 직접 제한해 주세요.";

/// 돌려주는 값: 경고 문구(없으면 None).
#[cfg(not(windows))]
pub fn restrict_to_current_user(_target: &str, _folder: bool) -> Option<String> {
    None
}

#[cfg(windows)]
pub fn restrict_to_current_user(target: &str, folder: bool) -> Option<String> {
    match win::current_user_sid() {
        None => Some(WARN_NO_SID.into()),
        Some(sid) => {
            if win::apply(target, folder, &sid) {
                None
            } else {
                Some(WARN_APPLY.into())
            }
        }
    }
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE, SET_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        AddAce, CopySid, CreateWellKnownSid, GetAce, GetAclInformation, GetLengthSid, GetTokenInformation, InitializeAcl, TokenUser, WinLocalSystemSid, AclSizeInformation, ACE_HEADER, ACL,
        ACL_REVISION, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, INHERITED_ACE, NO_INHERITANCE, PROTECTED_DACL_SECURITY_INFORMATION, SUB_CONTAINERS_AND_OBJECTS_INHERIT, TOKEN_QUERY,
        TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    pub fn current_user_sid() -> Option<Vec<u8>> {
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return None;
            }
            let mut len = 0u32;
            GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
            if len == 0 {
                CloseHandle(token);
                return None;
            }
            let mut buf = vec![0u8; len as usize];
            let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut c_void, len, &mut len);
            CloseHandle(token);
            if ok == 0 {
                return None;
            }
            let tu = &*(buf.as_ptr() as *const TOKEN_USER);
            let sid = tu.User.Sid;
            let n = GetLengthSid(sid);
            let mut out = vec![0u8; n as usize];
            if CopySid(n, out.as_mut_ptr() as *mut c_void, sid) == 0 {
                return None;
            }
            Some(out)
        }
    }

    fn system_sid() -> Option<Vec<u8>> {
        unsafe {
            let mut len = 68u32;
            let mut out = vec![0u8; len as usize];
            if CreateWellKnownSid(WinLocalSystemSid, null_mut(), out.as_mut_ptr() as *mut c_void, &mut len) == 0 {
                return None;
            }
            out.truncate(len as usize);
            Some(out)
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn apply(target: &str, folder: bool, user: &[u8]) -> bool {
        let Some(system) = system_sid() else { return false };
        let path = wide(target);
        unsafe {
            let mut old: *mut ACL = null_mut();
            let mut sd: *mut c_void = null_mut();
            if GetNamedSecurityInfoW(path.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), &mut old, null_mut(), &mut sd) != ERROR_SUCCESS {
                return false;
            }
            // 기존 DACL 에서 명시(비상속) ACE 만 남긴 새 ACL.
            let mut explicit: Vec<u8> = vec![0u8; 8];
            let mut ok = true;
            let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
            if !old.is_null() && GetAclInformation(old, &mut info as *mut _ as *mut c_void, std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32, AclSizeInformation) != 0 {
                let size = (info.AclBytesInUse as usize).max(8) + 8;
                explicit = vec![0u8; size];
                let acl = explicit.as_mut_ptr() as *mut ACL;
                if InitializeAcl(acl, size as u32, ACL_REVISION) == 0 {
                    ok = false;
                } else {
                    for i in 0..info.AceCount {
                        let mut ace: *mut c_void = null_mut();
                        if GetAce(old, i, &mut ace) == 0 {
                            ok = false;
                            break;
                        }
                        let h = &*(ace as *const ACE_HEADER);
                        if (h.AceFlags as u32 & INHERITED_ACE as u32) != 0 {
                            continue;
                        }
                        if AddAce(acl, ACL_REVISION, u32::MAX, ace, h.AceSize as u32) == 0 {
                            ok = false;
                            break;
                        }
                    }
                }
            } else {
                let acl = explicit.as_mut_ptr() as *mut ACL;
                if InitializeAcl(acl, 8, ACL_REVISION) == 0 {
                    ok = false;
                }
            }
            if !sd.is_null() {
                LocalFree(sd as _);
            }
            if !ok {
                return false;
            }
            let inherit = if folder { SUB_CONTAINERS_AND_OBJECTS_INHERIT } else { NO_INHERITANCE };
            let entry = |sid: &[u8]| EXPLICIT_ACCESS_W {
                grfAccessPermissions: FILE_ALL_ACCESS,
                grfAccessMode: SET_ACCESS,
                grfInheritance: inherit,
                Trustee: TRUSTEE_W {
                    pMultipleTrustee: null_mut(),
                    MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                    TrusteeForm: TRUSTEE_IS_SID,
                    TrusteeType: TRUSTEE_IS_UNKNOWN,
                    ptstrName: sid.as_ptr() as *mut u16,
                },
            };
            let entries = [entry(user), entry(&system)];
            let mut new_acl: *mut ACL = null_mut();
            if SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), explicit.as_ptr() as *const ACL, &mut new_acl) != ERROR_SUCCESS {
                return false;
            }
            let r = SetNamedSecurityInfoW(
                path.as_ptr() as *mut u16,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                new_acl,
                null(),
            );
            LocalFree(new_acl as _);
            r == ERROR_SUCCESS
        }
    }
}
