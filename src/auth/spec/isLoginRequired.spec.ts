import { isLogInRequired } from '../isLoginRequired'

describe('isLogInRequired', () => {
  it.each([
    '<form method="post" action="/SASLogon/login.do">',
    '<form method="post" action="/SASLogon/login">',
    '<form method="post" action="/login">',
    '<form method="post" action="login">',
    '<form method="post" action="https://sso.example.com/login?app=sas">'
  ])('detects a login form: %s', (html) => {
    expect(isLogInRequired(html)).toBe(true)
  })

  it.each([
    '<form method="post" action="/submit">',
    '<form method="post" action="/files/files">'
  ])('does not treat another form as a login form: %s', (html) => {
    expect(isLogInRequired(html)).toBe(false)
  })
})
