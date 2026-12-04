import 'package:flutter_appauth/flutter_appauth.dart';

import 'config.dart';

class HostedSignIn {
  HostedSignIn({required this.issuer, required this.clientId});
  final String issuer;
  final String clientId;

  Future<String?> restore() async => null;

  Future<String?> signIn() async {
    if (issuer.isEmpty) throw StateError('Configure the sign-in provider.');
    if (!localAuth && Uri.parse(issuer).scheme != 'https') {
      throw StateError('The sign-in provider must use HTTPS.');
    }
    final result = await const FlutterAppAuth().authorizeAndExchangeCode(
      AuthorizationTokenRequest(
        clientId,
        nativeRedirect,
        discoveryUrl: '$issuer/.well-known/openid-configuration',
        scopes: ['openid', 'profile'],
        promptValues: [localAuth ? 'login' : 'select_account'],
        allowInsecureConnections: localAuth,
      ),
    );
    return result.accessToken;
  }
}
