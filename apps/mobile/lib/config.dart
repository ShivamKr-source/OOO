import 'package:flutter/foundation.dart';

const fixtureEnabled = bool.fromEnvironment('FIELD_ATLAS_FIXTURE');
const localAuth =
    fixtureEnabled ||
    (!kReleaseMode && bool.fromEnvironment('FIELD_ATLAS_LOCAL_AUTH'));
const hostedClientId = String.fromEnvironment(
  'FIELD_ATLAS_CLIENT_ID',
  defaultValue: 'field-atlas-mobile',
);
const nativeRedirect = 'com.fieldatlas.app:/oauthredirect';

const _apiSetting = String.fromEnvironment('FIELD_ATLAS_API');
const _issuerSetting = String.fromEnvironment('FIELD_ATLAS_ISSUER');

String get _developmentHost =>
    !kIsWeb && defaultTargetPlatform == TargetPlatform.android
    ? '10.0.2.2'
    : 'localhost';

String get apiOrigin => _apiSetting.isEmpty && localAuth
    ? 'http://$_developmentHost:3000'
    : _apiSetting;

String get oidcIssuer => _issuerSetting.isEmpty && localAuth
    ? 'http://localhost:8081'
    : _issuerSetting;
