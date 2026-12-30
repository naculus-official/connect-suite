#!/usr/bin/env bash
# Builds the app twice from a directory made by prepare.mjs: once as itself and
# once as the "wallet app" that deep links open.
#
#   bash build.sh android|ios <prepared dir>
set -euo pipefail
platform=$1
cd "$2"
export EXPO_NO_TELEMETRY=1 CI=1
npx expo prebuild --no-install --platform "$platform"
mkdir -p out

if [ "$platform" = android ]; then
  gradle=android/app/build.gradle
  manifest=android/app/src/main/AndroidManifest.xml
  # Android 11+ answers canOpenURL only for schemes listed here.
  perl -0pi -e 's#</queries>#<intent><action android:name="android.intent.action.VIEW"/><data android:scheme="naculuswallet"/></intent></queries>#' "$manifest"
  assemble() {
    (cd android && ./gradlew --console=plain :app:assembleRelease \
      -PreactNativeArchitectures="${ABI:-x86_64}")
    cp android/app/build/outputs/apk/release/app-release.apk "out/$1.apk"
  }
  assemble app
  perl -pi -e "s/applicationId 'com.naculus.devicetest'/applicationId 'com.naculus.devicetest.wallet'/" "$gradle"
  perl -pi -e 's/(<data android:scheme=")naculustest"/$1naculuswallet"/' "$manifest"
  perl -0pi -e 's#</activity>#<intent-filter android:autoVerify="true"><action android:name="android.intent.action.VIEW"/><category android:name="android.intent.category.DEFAULT"/><category android:name="android.intent.category.BROWSABLE"/><data android:scheme="https" android:host="wallet.example.com"/></intent-filter></activity>#' "$manifest"
  assemble wallet
else
  (cd ios && pod install)
  xcodebuild -workspace ios/NaculusDeviceTest.xcworkspace \
    -scheme NaculusDeviceTest -configuration Release -sdk iphonesimulator \
    -destination 'generic/platform=iOS Simulator' -derivedDataPath build \
    ARCHS=arm64 ONLY_ACTIVE_ARCH=NO CODE_SIGN_IDENTITY=- -quiet
  cp -R build/Build/Products/Release-iphonesimulator/NaculusDeviceTest.app out/app.app
  cp -R out/app.app out/wallet.app
  plist=out/wallet.app/Info.plist
  /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier com.naculus.devicetest.wallet" "$plist"
  /usr/libexec/PlistBuddy -c "Delete :CFBundleURLTypes" "$plist"
  /usr/libexec/PlistBuddy \
    -c "Add :CFBundleURLTypes array" \
    -c "Add :CFBundleURLTypes:0 dict" \
    -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes array" \
    -c "Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string naculuswallet" "$plist"
  codesign --force --sign - out/wallet.app
fi
ls -la out
