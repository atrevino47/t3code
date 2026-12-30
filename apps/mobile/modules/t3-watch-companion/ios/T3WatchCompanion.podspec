Pod::Spec.new do |s|
  s.name = 'T3WatchCompanion'
  s.version = '1.0.0'
  s.summary = 'Paired Apple Watch communication for T3 Code mobile.'
  s.description = 'Relays watch requests to the iPhone app and publishes the latest selected thread status.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.swift_version = '5.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'WatchConnectivity'
  s.source_files = '*.swift'
end
